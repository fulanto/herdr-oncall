import { readFileSync } from "node:fs";
import {
  askedPing,
  askedQuestion,
  blockedSnippet,
  callState,
  currentPaneStatus,
  dialogChoices,
  dialogFingerprint,
  escalateAfterSec,
  escalationText,
  lookupAgentByName,
  modeEnabled,
  paneHasAgent,
  paneStatePath,
  panelAvailable,
  panelFocus,
  pingChannels,
  readPaneScreen,
  remoteChannels,
  roleSettings,
  runHerdr,
  saveScreen,
  screenHasLiveDialog,
  sessionDialog,
  sessionDialogBody,
  showPanel,
  sleep,
  stuckFor,
  writeFileAtomic,
} from "../lib/index.mjs";
import { deliverReply, herdrErrorText, herdrFailed, rememberOutbound } from "./reply.mjs";
import { panelChain, panelTyped, printPanelStep } from "./panel-answer.mjs";
import { describeError } from "./poller.mjs";

// An orchestrator's or a worker's dialog is approved by the layer above it, so
// the hook neither pings nor opens a panel for one. It writes down what is on
// screen and when it appeared, and the poller, the one process that is always
// running, looks again every half minute: the same dialog still waiting past
// the threshold means nobody above got to it, and only then does the user hear
// about it, once. A wait inside the hook would have meant one sleeping process
// per dialog for ten minutes, and the hook of an agent that is itself stuck is
// exactly the one that cannot be relied on to wake up.

export const ESCALATION_CHECK_MS = 30_000;

function storePath() {
  return paneStatePath("escalations.json");
}

export function readEscalations() {
  try {
    const store = JSON.parse(readFileSync(storePath(), "utf8"));
    return store && typeof store === "object" ? store : {};
  } catch {
    return {};
  }
}

// The hook arms and the poller settles, each its own process.
function writeEscalations(store) {
  writeFileAtomic(storePath(), JSON.stringify(store));
}

// Whether two sightings are the same dialog: by the tool call when both have
// one (a form excepted, since one call asks all its questions), else by the
// screen's fingerprint, which moves when the pane is redrawn at another width.
// A question asked by message has only its call to go by.
function sameCall(a, b) {
  const tells = (call) => Boolean(call?.id) && (!call.asks || Boolean(call.waits));
  return tells(a) && tells(b);
}

// The hook's side. The same dialog seen again (Herdr fires `blocked` more than
// once for one) keeps its original start, so the clock is not reset by noise;
// a different dialog starts over. Returns { kept, record }.
export function armEscalation({ paneId, role, name, kind, where, fingerprint, call, thresholdSec }, now = Date.now()) {
  const store = readEscalations();
  const previous = store[paneId];
  const same =
    previous &&
    previous.role === role &&
    (sameCall(previous.call, call) ? previous.call.id === call.id : previous.fingerprint === fingerprint);
  if (same) {
    store[paneId] = { ...previous, name, kind, where };
    writeEscalations(store);
    return { kept: true, record: store[paneId] };
  }
  const record = { paneId, role, name, kind, where, fingerprint, call, startedAt: now, armedThresholdSec: thresholdSec };
  store[paneId] = record;
  writeEscalations(store);
  return { kept: false, record };
}

// Applies one record's outcome to the file as it is now, not as it was read at
// the start of the pass: the hook can arm a newer dialog for the same pane
// while a ping is on its way, and a whole-store write would erase it. `change`
// is only applied while the record is still the one that was looked at.
function settle(paneId, seen, change) {
  const store = readEscalations();
  const current = store[paneId];
  if (!current || current.startedAt !== seen.startedAt || current.fingerprint !== seen.fingerprint) {
    return;
  }
  const next = change(current);
  if (next) {
    store[paneId] = next;
  } else {
    delete store[paneId];
  }
  writeEscalations(store);
}

function paneClosed(paneId, run) {
  const result = run(["pane", "get", paneId]);
  return herdrFailed(result) && /pane_not_found|not found/i.test(herdrErrorText(result));
}

// What the pane shows now, as far as this record is concerned:
// { kind: "live", screen, fingerprint } | { kind: "gone" } | { kind: "closed" }
// | { kind: "unreadable" }. A blank read is never evidence that the dialog
// went away (one read can land mid-redraw), and neither is one read without a
// dialog: it is read again a moment later before the record is dropped.
//
// Nor is the screen alone evidence that a dialog is still up. An agent that
// prints dialog text of its own (it was reading a session record full of
// approvals) ends its output on a question and numbered choices, and with only
// a spinner and the prompt box under them that reads as a live dialog: the
// poller kept resetting a worker's clock for "a different dialog" while Herdr
// said, correctly, that the worker was working, and ten minutes of that output
// would have sent an escalation for nothing. So a dialog on screen also needs
// Herdr not to say `working`. The hook only arms on `blocked`; a background
// subagent's dialog that Herdr reports as `working` was never in scope. `done`
// or `idle` with a dialog drawn is Herdr missing one, and still counts, as does
// a status that cannot be read.
async function observe(record, { run, readScreen, wait, recheckMs }) {
  const live = (screen) => screenHasLiveDialog(screen) && currentStatus(record.paneId, run) !== "working";
  const first = readScreen(record.paneId);
  if (!String(first).trim()) {
    return paneClosed(record.paneId, run) ? { kind: "closed" } : { kind: "unreadable" };
  }
  if (live(first)) {
    return { kind: "live", screen: first, fingerprint: dialogFingerprint(first) };
  }
  if (!record.fingerprint) {
    // An agent whose integration owns its state has no dialog to draw; its
    // status is the witness, as in the hook.
    const status = currentStatus(record.paneId, run);
    return status === "blocked" ? { kind: "live", screen: first, fingerprint: undefined } : { kind: "gone" };
  }
  await wait(recheckMs);
  const second = readScreen(record.paneId);
  if (!String(second).trim()) {
    return { kind: "unreadable" };
  }
  if (live(second)) {
    return { kind: "live", screen: second, fingerprint: dialogFingerprint(second) };
  }
  return { kind: "gone" };
}

function currentStatus(paneId, run) {
  return currentPaneStatus(paneId, run);
}

// An escalation is about an agent stopped at a dialog nobody answered. Once
// that agent has exited or been released, the pane is back to its shell and
// nothing in it can be waiting, whatever the screen reads as or the session
// says: a released worker's shell still showed the command line that had
// started it (`--permission-mode …`), the screen reading took that for a
// dialog, its clock started over on it as "a different dialog", and the shell
// was escalated, and again each time it changed. Asked twice, a moment apart,
// as a read without the dialog is: a dropped record does not come back, since
// the hook arms again only on a new `blocked`. A pane get that fails says
// nothing either way.
async function agentGone(paneId, { run, wait, recheckMs }) {
  if (paneHasAgent(paneId, run) !== false) {
    return false;
  }
  await wait(recheckMs);
  return paneHasAgent(paneId, run) === false;
}

// What the pane holds now: no agent at all ({ kind: "agentless" }), or what
// observe sees on it.
async function look(record, pass) {
  return (await agentGone(record.paneId, pass)) ? { kind: "agentless" } : observe(record, pass);
}

function label(record) {
  return `${record.role} · ${record.name} · ${record.where || record.paneId}`;
}

function titleFor(record) {
  const kind = String(record.kind || "agent");
  return `blocked · ${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
}

// The dialog's body for the ping: the open call from the agent's session when
// one matches the screen, the screen otherwise, as for a blocked ping.
function dialogBody(record, screen, run) {
  const fromSession = sessionDialogBody(record.paneId, screen, { run });
  if (fromSession) {
    return fromSession;
  }
  saveScreen("last-blocked-screen.txt", screen);
  return blockedSnippet(screen);
}

// Default edges, for the poller. Tests pass their own.
function defaultPing({ record, text, options, fingerprint, call, asked, channels }) {
  return pingChannels(channels, text, {
    status: "blocked",
    options,
    where: record.where || record.paneId,
    describe: describeError,
    sent: (channel, messageId) =>
      rememberOutbound({
        messageId,
        paneId: record.paneId,
        status: "blocked",
        where: record.where,
        title: titleFor(record),
        fingerprint,
        options,
        channel,
        text,
        call,
        asked,
      }),
  });
}

// How often the escalation's panel comes back after an answer that did not
// land (the dialog changed under the click, or takes no typed words).
const PANEL_REOPENS = 5;

// What the escalation's panel shows, from the escalation's text: its heading
// and the line that says who normally approves stay for as long as the panel
// is up, the body and the choices are the dialog's.
function panelView({ text, options, fingerprint, call, asked }) {
  const lines = text.split("\n");
  return { title: lines[0], lead: lines[2], body: lines.slice(4).join("\n"), options, fingerprint, call, asked };
}

// The dialog that is up now, under the same heading: where a click did not
// land because the dialog had changed under it.
function viewOfScreen(record, view, screen, run) {
  return {
    title: view.title,
    lead: view.lead,
    body: blockedSnippet(screen),
    options: dialogChoices(screen),
    fingerprint: dialogFingerprint(screen),
    call: sessionDialog(record.paneId, screen, { run })?.call,
  };
}

// The panel closes when no dialog is left on screen (twice in a row), not when
// the dialog is merely redrawn, and when no agent is left in the pane, where
// nothing can be waiting whatever the shell reads as. A question asked by
// message (`asked`) draws no dialog and is off the screen once its turn ends:
// its panel stays until a message has answered the question.
function panelArgs(record, view, { readScreen, state, run }) {
  let gone = 0;
  const stillUp = (screen) =>
    paneHasAgent(record.paneId, run) !== false && (view.asked ? state(view.call) !== "answered" : screenHasLiveDialog(screen));
  return {
    paneId: record.paneId,
    title: view.title,
    where: record.where || record.paneId,
    body: [view.lead, "", view.note ? `${view.body}\n\n${view.note}` : view.body].join("\n"),
    options: view.options,
    kind: "blocked",
    focus: panelFocus({ status: "blocked" }),
    callId: view.call?.id,
    until: () => {
      const screen = readScreen(record.paneId);
      if (!String(screen).trim()) {
        return false;
      }
      gone = stillUp(screen) ? 0 : gone + 1;
      return gone >= 2 ? "moved-on" : false;
    },
  };
}

// No phone paired: the desktop panel is the one way left to reach the user.
// It stays up for its whole timeout, and an answer is followed by whatever
// comes next (panelChain, inbound/panel-answer.mjs): a click that did not land
// reopens it on the dialog that is up now, words the dialog cannot take reopen
// it as it was with the reason under it, and a call that asks several
// questions by message shows them one after another. Every edge is a
// parameter, so the whole chain runs in a test with no panel and no pane.
export async function escalationPanel(
  { record, text, options, fingerprint, call, asked, run, readScreen },
  { show = showPanel, deliver = deliverReply, state = callState, log = console.log, error = console.error } = {},
) {
  const where = label(record);
  return panelChain(panelView({ text, options, fingerprint, call, asked }), {
    name: "escalation panel",
    where,
    reopens: PANEL_REOPENS,
    show: async (view) => {
      const result = await show(panelArgs(record, view, { readScreen, state, run }));
      if (result.kind === "button" || result.kind === "text") {
        return { outcome: "answered", typed: panelTyped(view.options, result) };
      }
      log(`escalation panel closed · ${where} · ${result.reason || result.kind}`);
      return { outcome: "closed" };
    },
    deliver: (typed, view) => deliver(record.paneId, typed, "blocked", { fingerprint: view.fingerprint, call: view.call, asked: view.asked, run }),
    viewOf: (screen, view) => viewOfScreen(record, view, screen, run),
    onStep: (step) => printPanelStep(step, { log, error }),
  });
}

// The poller's edge: not waited on by the pass.
function defaultPanel(shown) {
  escalationPanel(shown).catch((error) => console.error(`escalation panel failed · ${label(shown.record)}: ${describeError(error)}`));
}

// A question asked by message draws no dialog, and herdr stops calling the
// pane blocked when its turn ends, with the question still unanswered. So with
// no dialog on screen the session is the witness: `question` is the one still
// waiting, and there is none once a message has followed it. `byMessage` says
// whether the session was asked at all: it is not while a dialog is up, which
// is then what the pass looks at.
function questionByMessage(paneId, record, seen, asked) {
  const byMessage = Boolean(record.call?.waits) && (seen.kind === "gone" || (seen.kind === "live" && seen.fingerprint === undefined));
  return { byMessage, question: byMessage ? asked(paneId) : undefined };
}

// Why a record is done with, when it is.
function clearedBecause(seen, { byMessage, question }) {
  if (seen.kind === "closed") {
    return "pane closed";
  }
  if (seen.kind === "agentless") {
    return "agent gone";
  }
  if (byMessage) {
    return question ? undefined : "question answered";
  }
  return seen.kind === "gone" ? "dialog gone" : undefined;
}

// The same dialog, by its call when there is one: a call still waiting for its
// result has not been answered, however its dialog is redrawn (an
// orchestrator's screen is redrawn at another width as easily as anyone's, and
// its clock kept starting over, so it could never come due). A question asked
// by message is the same one while the session's open question is its call.
function sameDialog(paneId, record, seen, question, { state, screenCall }) {
  if (question) {
    return question.call.id === record.call.id;
  }
  const callNow = record.call?.id && !record.call.asks ? state(record.call) : undefined;
  if (callNow === "open") {
    const onScreen = screenCall(paneId, seen.screen);
    return !onScreen?.id || onScreen.id === record.call.id;
  }
  return callNow === "answered" ? false : seen.fingerprint === record.fingerprint;
}

// How long this record waits before it is the user's. An orchestrator's wait
// depends on what the main session runs, which is asked once per pass.
function thresholdSecFor(record, pass) {
  if (record.role === "supervisor" && pass.mainKind === undefined) {
    pass.mainKind = lookupAgentByName(pass.settings.mainAgentName, pass.run).kind ?? null;
  }
  return escalateAfterSec({ role: record.role, mainKind: pass.mainKind ?? undefined, settings: pass.settings });
}

// What goes out for a dialog that is due: the text, the buttons, and what a
// reply is checked against. The card carries the dialog as it is drawn now and
// the call it is about. A question asked by message has its body and choices
// from the session, and `asked` tells a reply which of the call's questions it
// answers.
function dueView(record, seen, question, elapsedMs, body) {
  const questions = question?.questions.map(({ title, options }) => ({ title, options }));
  const view = questions ? askedPing(questions, 0) : undefined;
  return {
    text: escalationText({
      role: record.role,
      name: record.name,
      elapsedMs,
      where: record.where || record.paneId,
      body: view ? view.body : body(record, seen.screen),
    }),
    options: view ? view.options : dialogChoices(seen.screen, { hookAuthoritative: !record.fingerprint }),
    fingerprint: seen.fingerprint ?? record.fingerprint,
    call: record.call,
    asked: questions ? { item: 0, answers: [], questions } : undefined,
  };
}

// To the phone, else to the panel, else nowhere, and the log says which.
async function sendDue(record, due, elapsedMs, { channels, panelReady, ping, panel, run, readScreen, log }) {
  if (channels.length) {
    log(`escalated · ${label(record)} · after ${stuckFor(elapsedMs)}`);
    await ping({ record, ...due, channels, run, readScreen });
    return "pinged";
  }
  if (panelReady) {
    log(`escalated · ${label(record)} · after ${stuckFor(elapsedMs)} · desktop panel, no phone channel paired`);
    panel({ record, ...due, run, readScreen });
    return "panel";
  }
  log(`not sent · ${label(record)} · escalation due, but no paired phone channel and no panel`);
  return "unsent";
}

// Another dialog than the one that was armed is waiting now: the record is
// about that one from here on, and its clock starts over.
function countAfresh(paneId, record, seen, question, { now, screenCall, log }) {
  const call = question?.call ?? screenCall(paneId, seen.screen);
  settle(paneId, record, (current) => ({
    ...current,
    fingerprint: seen.fingerprint,
    call,
    startedAt: now,
    escalatedAt: undefined,
    heldAt: undefined,
  }));
  log(`escalation reset · ${label(record)} · a different dialog is up, counting from now`);
}

// One armed dialog. Returns what became of it.
async function checkOne(paneId, record, pass) {
  const { now, log } = pass;
  const seen = await look(record, pass);
  if (seen.kind === "unreadable") {
    return "unreadable";
  }
  const waiting = questionByMessage(paneId, record, seen, pass.asked);
  const cleared = clearedBecause(seen, waiting);
  if (cleared) {
    settle(paneId, record, () => undefined);
    log(`escalation cleared · ${label(record)} · ${cleared}`);
    return "cleared";
  }
  const { question } = waiting;
  if (!sameDialog(paneId, record, seen, question, pass)) {
    countAfresh(paneId, record, seen, question, pass);
    return "reset";
  }
  if (record.escalatedAt) {
    return "already";
  }
  const elapsedMs = now - Number(record.startedAt);
  if (elapsedMs < thresholdSecFor(record, pass) * 1000) {
    return "waiting";
  }
  if (!pass.enabled) {
    if (!record.heldAt) {
      settle(paneId, record, (current) => ({ ...current, heldAt: now }));
      log(`escalation held · ${label(record)} · oncall is off`);
    }
    return "held";
  }
  const due = dueView(record, seen, question, elapsedMs, pass.body);
  // Marked before the send, so a slow or failed ping is still only tried once
  // per dialog: a second identical escalation is worse than none.
  settle(paneId, record, (current) => ({ ...current, escalatedAt: now }));
  return sendDue(record, due, elapsedMs, pass);
}

// One pass over every armed dialog. Every edge is a parameter so the whole
// decision runs in a test with a fake clock and a fake herdr.
export async function checkEscalations({
  now = Date.now(),
  run = runHerdr,
  readScreen = (paneId) => readPaneScreen(paneId, {}, run),
  settings = roleSettings(),
  enabled = modeEnabled(),
  channels = remoteChannels(),
  panelReady = panelAvailable(),
  mainKind,
  ping = defaultPing,
  panel = defaultPanel,
  body = (record, screen) => dialogBody(record, screen, run),
  state = callState,
  screenCall = (paneId, screen) => sessionDialog(paneId, screen, { run })?.call,
  asked = (paneId) => askedQuestion(paneId, { run }),
  wait = sleep,
  recheckMs = 1000,
  log = console.log,
} = {}) {
  const pass = { now, run, readScreen, settings, enabled, channels, panelReady, mainKind, ping, panel, body, state, screenCall, asked, wait, recheckMs, log };
  const outcomes = [];
  for (const [paneId, record] of Object.entries(readEscalations())) {
    outcomes.push({ paneId, outcome: await checkOne(paneId, record, pass) });
  }
  return outcomes;
}

// The poller's loop around it.
export async function escalationLoop({ reload = () => {}, every = ESCALATION_CHECK_MS } = {}) {
  while (true) {
    try {
      reload();
      if (Object.keys(readEscalations()).length) {
        await checkEscalations();
      }
    } catch (error) {
      console.error(`escalation check failed · ${describeError(error)}`);
    }
    await sleep(every);
  }
}
