import {
  actionCommand,
  agentDetectionSkipped,
  apiErrorLine,
  apiErrorMessage,
  askedPing,
  askedQuestion,
  blockedDelayMs,
  blockedDelayStillMine,
  blockedSnippet,
  blockedWaitVerdict,
  callState,
  channelList,
  consecutiveGate,
  currentPaneStatus,
  decideBlockedReal,
  dialogChoices,
  dialogFingerprint,
  doneSnippet,
  ensureIntegrations,
  escalateAfterSec,
  eventGate,
  formatMessage,
  formatWhere,
  integrationLines,
  loadDotEnv,
  lookupAgentByName,
  MAIN_BLOCKED_TITLE,
  mainBlockedText,
  markBlockedDelay,
  modeEnabled,
  nextDialog,
  notOwnerReason,
  notifyPlan,
  ownership,
  ownershipLines,
  paneAgentName,
  paneIdFrom,
  paneRole,
  panelAvailable,
  panelFocus,
  pingChannels,
  readJsonEnv,
  readPaneScreen,
  readScreenSettled,
  remoteChannels,
  resolveStatus,
  resolveWorktree,
  roleSettings,
  saveScreen,
  screenHasLiveDialog,
  screenHasOpenMenu,
  sessionAnswer,
  sessionDialog,
  shouldDebounce,
  showPanel,
  sleep,
  statusTitle,
  stillBlocked,
  stuckFor,
  userAtPane,
} from "../lib/index.mjs";
import { alreadyShown, deliverReply, rememberOutbound } from "../inbound/reply.mjs";
import { panelChain, panelTyped, printPanelStep } from "../inbound/panel-answer.mjs";
import { describeError, ensurePoller } from "../inbound/poller.mjs";
import { armEscalation } from "../inbound/escalation.mjs";
import { mainDonePings, pendingAnswers, sendMainPings } from "../inbound/main-inbox.mjs";

// Every way this hook ends without a ping says so in the plugin log, for the
// statuses someone waits on. When a colleague's blocked pings stopped reaching
// Feishu while `test` still did, the log had nothing to offer: a hook that
// dropped the event, one that waited and found the dialog answered, and one
// that sent the ping all left the same empty line.
const context = readJsonEnv("HERDR_PLUGIN_CONTEXT_JSON");
const event = readJsonEnv("HERDR_PLUGIN_EVENT_JSON");
const paneId = paneIdFrom(event, context);
const reported = resolveStatus(event, context);

// Herdr fires this hook for the panes of every session a machine runs, and a
// pane id means something only in the server it came from. Oncall serves one
// session (src/lib/owner.mjs): an event from any other ends here, before the
// poller, a ping, a panel or a state file is touched. A status someone waits
// on says why; working and idle, which arrive every turn, stay silent.
const own = ownership();
for (const line of ownershipLines(own)) {
  console.log(line);
}
if (!own.mine) {
  const { reason } = eventGate(reported, { notOwner: notOwnerReason(own) });
  if (reason) {
    console.log(`not sent · ${reported} · ${paneId} · ${reason}`);
  }
  process.exit(0);
}

loadDotEnv();
ensurePoller();

if (!modeEnabled()) {
  const { reason } = eventGate(reported, { enabled: false });
  if (reason) {
    console.log(`off · ${reported} · ${paneId} · ${reason}; turn it back on: ${actionCommand("enable")}`);
  }
  process.exit(0);
}

// The paired channels CHANNEL selects; empty when none is paired.
const channels = remoteChannels();
const usePanel = panelAvailable();

if (!channels.length && !usePanel) {
  console.error("no remote channel paired (telegram or feishu) and no desktop panel");
  process.exit(0);
}

// Herdr misses some questions. Claude Code's multi-question form has been
// reported `done`, and then `idle`, with the form still up and waiting, and the
// done panel showed it as plain text with nothing to press. A `done` with an
// open menu on screen is a block, and the rest of this hook handles it as one.
// It is settled before the NOTIFY_ON filter, so a setup that only asks for
// questions still gets this one.
const turnEnded = reported === "done" || reported === "finish";
const menuUp = turnEnded && screenHasOpenMenu(await readScreenSettled(() => readPaneScreen(paneId), { sleep }));
// So is a `done` whose turn left a question asked by message unanswered
// (askedQuestion). A Codex main session that keeps its watching in the
// background asks and ends the turn at once: herdr may never get to say
// blocked, the question is off the screen a second later, and the answer is
// still wanted. This one really is a done as well, so the turn's own report
// goes out first, by the rules of any done (reportTurn), and then the question
// is handled as a block: panel, wait, card, and one card per call however many
// events name it (alreadyShown). A setup that does not ask for questions gets
// the done as it always did.
const askedAtEnd = turnEnded && !menuUp && eventGate("blocked").go ? askedQuestion(paneId) : undefined;
const promoted = menuUp || Boolean(askedAtEnd);
const status = promoted ? "blocked" : reported;

const gate = eventGate(status);
if (!gate.go) {
  if (gate.reason) {
    console.log(`ignored · ${paneId} · ${gate.reason}`);
  }
  process.exit(0);
}

const worktree = resolveWorktree(context, event, paneId);
if (worktree) {
  context.worktree = worktree;
}
const where = formatWhere(context, event);
const title = statusTitle(context, event, status);
const isDone = status === "done" || status === "finish";
if (menuUp) {
  console.log(`menu on screen · ${where} · herdr said ${reported}`);
}
if (askedAtEnd) {
  console.log(`question unanswered · ${where} · herdr said ${reported}, and the turn asked one by message`);
}

// A form has a handful of tabs. The cap is only a backstop against a dialog
// that keeps changing shape without ever being satisfied.
const MAX_FORM_ANSWERS = 12;

// This hook can wait a minute or more before it does anything a user sees (a
// panel's timeout, BLOCKED_DELAY_SEC), and `poll` in another session can move
// Oncall there meanwhile. So the ownership is read again before a ping, a
// panel or an armed escalation: a pane that is no longer Oncall's is not
// pinged, and the record of it is not written into the new owner's state.
function stillOwnerOrExit() {
  const now = ownership({ claim: "never" });
  if (!now.mine) {
    console.log(`not sent · ${where} · ${notOwnerReason(now)}`);
    process.exit(0);
  }
}

function readScreen() {
  if (status === "blocked") {
    return readPaneScreen(paneId);
  }
  if (isDone) {
    return readPaneScreen(paneId, { recent: true });
  }
  return "";
}

// The screen is the source of truth for `blocked`. Herdr reports the status
// from its own text matching, which fires on dialog wording anywhere in the
// recent buffer — an agent that merely printed a permission prompt pins the
// pane at blocked — and the value it hands back can also be a stale one from
// the previous detection pass. A pane that still reads blank after
// `readScreenSettled` is a redraw that never finished or a pane that is gone;
// it is skipped outright, and Herdr's status is never consulted for it.
//
// The exception is an agent whose lifecycle a hook owns (Herdr 0.9.0: Pi, OMP,
// Kimi Code, OpenCode, Kilo, MastraCode): there is no menu to find, so the
// integration's own `blocked` is the only witness there is.
//
// The other one is a question Codex asked by message (request_user_input_async,
// see askedQuestion): it draws no dialog, only two lines above the prompt box
// while its turn goes on and nothing once it has ended. Every such event used
// to end here as "blocked but no dialog on screen", so the user was never told
// the main session had asked something. The session says what is asked, and
// that it is still waiting: herdr's status has no say in it, since the turn
// ending takes the status to done and leaves the question unanswered.
let hookAuthoritative = false;
let detectionSkippedCache;
// The question asked by message this pane waits on ({ call, questions }),
// while that is what the latest blockedIsReal found.
let askedNow;

// One `agent get` per hook process: the panel polls this every 2s.
function detectionSkipped() {
  if (detectionSkippedCache === undefined) {
    detectionSkippedCache = { value: agentDetectionSkipped(paneId) };
  }
  return detectionSkippedCache.value;
}

function blockedIsReal(screen) {
  if (!String(screen).trim()) {
    // Nothing on the pane after several retries: a redraw that never finished,
    // or a pane that is gone. Either way there is no question to relay, and an
    // empty panel is exactly the bug this gate exists to prevent.
    return Boolean(decideBlockedReal({ screenReadable: false }));
  }
  const live = screenHasLiveDialog(screen);
  const skipped = live ? undefined : detectionSkipped();
  const asked = questionBehind(screen, live, skipped);
  const verdict = decideBlockedReal({
    screenLive: live && !asked,
    detectionSkipped: skipped,
    stillBlocked: skipped === true ? stillBlocked(paneId) : false,
    asked: Boolean(asked),
  });
  keepVerdict(verdict, asked);
  return Boolean(verdict);
}

// The session's question asked by message, when the screen does not settle
// what the pane waits on. A dialog that is up for certain needs no session: a
// menu with its cursor on a choice, or one herdr calls blocked right now.
// Anything less can be the end of a turn that reads like a dialog (a closing
// message that repeats the question and its numbered choices, with only the
// prompt box under it), and then the session's question, when it has one, is
// what waits.
function questionBehind(screen, live, skipped) {
  const certain = live && (screenHasOpenMenu(screen) || stillBlocked(paneId));
  return certain || skipped === true ? undefined : askedQuestion(paneId);
}

// Tracks the latest verdict, and says so the first time: if a menu does appear
// later, the ping gets its buttons and its fingerprint back.
function keepVerdict(verdict, asked) {
  if (verdict === "hook-authoritative" && !hookAuthoritative) {
    console.log(`hook-authoritative · ${where}`);
  }
  if (verdict === "asked" && askedNow?.call.id !== asked.call.id) {
    console.log(`asked by message · ${where} · ${asked.questions.length} question${asked.questions.length > 1 ? "s" : ""}, from the session`);
  }
  hookAuthoritative = verdict === "hook-authoritative";
  askedNow = verdict === "asked" ? asked : undefined;
}

// A skip that explains itself: the log line carries the bottom of the screen,
// and the full capture lands on disk so an unrecognised dialog shape can become
// a test fixture instead of a silent drop.
function skipTrace(screen) {
  const lines = String(screen ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-8)
    .map((line) => (line.length > 120 ? `${line.slice(0, 120)}…` : line));
  saveScreen("last-skipped-screen.txt", screen);
  return `tail: ${lines.join(" | ") || "(empty screen)"}`;
}

// A blank pane and a pane whose dialog the parser did not recognise are two
// different failures, and only the second one is worth a fixture.
function blockedSkipReason(screen) {
  return String(screen ?? "").trim()
    ? "blocked but no dialog on screen"
    : "blocked but pane screen empty";
}

// What a blocked dialog is about. The agent's session has the call verbatim —
// the whole command, not what fit on the screen — and is used when one of its
// open calls is the one on screen; otherwise the body is read off the screen.
// The choices, the keys and the fingerprint always come from the screen,
// since that is what a reply presses. The call itself (`dialogCall`) is what
// tells this dialog from another one later, however the screen is redrawn.
// One session read per distinct screen: the panel re-renders the same one
// while it follows a form.
let bodyMemo;
function blockedDialog(screen) {
  if (bodyMemo?.screen !== screen) {
    const fromSession = sessionDialog(paneId, screen);
    bodyMemo = {
      screen,
      body: fromSession?.body ?? blockedSnippet(screen),
      call: fromSession?.call,
      source: fromSession ? "session" : "screen",
    };
    if (!fromSession) {
      saveScreen("last-blocked-screen.txt", screen);
    }
    console.log(`blocked · ${where} · body from ${bodyMemo.source}`);
  }
  return bodyMemo;
}

function blockedBody(screen) {
  return blockedDialog(screen).body;
}

function dialogCall(screen) {
  return hookAuthoritative ? undefined : blockedDialog(screen).call;
}

// What the pane is waiting on, as a ping and a panel show it: the body, the
// buttons, and what a reply is checked against. For the dialog on screen that
// is the screen's own choices and fingerprint and the call it is about. A
// question asked by message has neither a dialog nor a fingerprint: its body
// and choices are the session's, and `asked` is what a reply to it needs
// (which question of the call, the answers before it, the questions).
function blockedView(screen) {
  if (askedNow) {
    const questions = askedNow.questions.map(({ title, options }) => ({ title, options }));
    // Answers the panel already took for this call are kept: a ping that
    // follows the panel asks the question it had got to, not the first again.
    const at = lastMore?.callId === askedNow.call.id ? lastMore : { item: 0, answers: [] };
    return { screen, ...askedPing(questions, at.item), fingerprint: undefined, call: askedNow.call, asked: { item: at.item, answers: at.answers, questions } };
  }
  return {
    screen,
    body: blockedBody(screen),
    options: dialogChoices(screen, { hookAuthoritative }),
    fingerprint: hookAuthoritative ? undefined : dialogFingerprint(screen),
    call: dialogCall(screen),
  };
}

// The answers the panel has taken so far for a call that asks several
// questions by message ({ item, answers, questions, callId }), kept so that a
// ping which follows the panel asks the question it had got to.
let lastMore;

// The pane moved on without us: the dialog is gone from the screen (answered
// in Herdr) or, for done, the agent was given new work. A hook-authoritative
// block has no dialog to watch, so its witness is the status instead. A
// question asked by message has its session: it is gone when a message has
// answered it, and not when its turn ends.
const dialogGone = consecutiveGate(2);

function paneMovedOn() {
  if (status === "blocked") {
    if (hookAuthoritative) {
      const live = currentPaneStatus(paneId);
      return Boolean(live) && live !== "blocked";
    }
    if (askedNow) {
      return dialogGone.observe(callState(askedNow.call) === "answered");
    }
    const screen = readScreen();
    if (!String(screen).trim()) {
      // A pane mid-redraw reads back blank. That is not the dialog going away,
      // and closing the panel on it loses a question nobody answered.
      return false;
    }
    return dialogGone.observe(!blockedIsReal(screen));
  }
  const live = currentPaneStatus(paneId);
  if (!live) {
    return false;
  }
  return live === "working" || live === "blocked";
}

// Reasons to close an open panel, polled while it is up.
function panelShouldClose() {
  if (paneMovedOn()) {
    return "moved-on";
  }
  if (userAtPane(paneId)) {
    return "at-pane";
  }
  return false;
}

// Shows the panel once. Returns "answered" with what the user pressed or typed
// in `typed`, or how the panel ended without an answer: "resolved" | "at-pane"
// | "superseded" | "yielded" | "unavailable" | "timeout" | "dismiss" |
// "skipped". No panel takes the keyboard as it opens; panelFocus says whether
// it can be clicked into.
async function runPanel({ options, body, timeoutMs, call }) {
  stillOwnerOrExit();
  if (userAtPane(paneId)) {
    console.log(`panel skipped · ${where} · pane is on screen`);
    return { outcome: "skipped" };
  }
  console.log(`panel · ${title} · ${where}`);
  const result = await showPanel({
    paneId,
    title,
    where,
    body,
    options,
    timeoutMs,
    until: panelShouldClose,
    kind: status === "blocked" ? "blocked" : "report",
    focus: panelFocus({ status }),
    callId: call?.id,
  });
  if (result.kind === "yielded") {
    console.log(`panel yielded · ${where} · a question is already on screen`);
    return { outcome: "yielded" };
  }
  if (result.kind === "button" || result.kind === "text") {
    return { outcome: "answered", typed: panelTyped(options, result) };
  }
  if (result.kind === "resolved") {
    console.log(`panel closed · ${where} · ${result.reason}`);
    return { outcome: result.reason === "at-pane" ? "at-pane" : "resolved" };
  }
  return { outcome: result.kind };
}

// What a ping for `as` says, its buttons, and what a reply to it is checked
// against (`view`, for a blocked one). A hook-authoritative block has no menu
// on screen: nothing to put on buttons and nothing to fingerprint, so the
// reply comes back as free text. With drover, the main session's own dialog
// reads "主会话在等你确认" and carries no location line (`mainLayout`); every
// other pane's ping is as it always was.
function remoteMessage(screen, doneBody, as) {
  const view = as === "blocked" ? blockedView(screen) : undefined;
  const snippet = view ? view.body : turnSnippet(screen, doneBody, as);
  const mainLayout = role === "main" && as === "blocked";
  return {
    view,
    options: view?.options ?? [],
    mainLayout,
    text: mainLayout ? mainBlockedText(snippet) : formatMessage(context, event, as, snippet),
  };
}

// What a finished turn's ping carries: its answer, from the session when the
// caller has it, else read off the screen.
function turnSnippet(screen, doneBody, as) {
  return as === "done" || as === "finish" ? (doneBody ?? doneSnippet(screen)) : "";
}

// `as` is the status the ping is for when that is not what the event is being
// handled as: the report of a turn that also left a question (reportTurn).
async function pingRemote(screen, doneBody, { replyTo, as = status } = {}) {
  stillOwnerOrExit();
  if (!channels.length) {
    console.log(`not sent · ${where} · no paired phone channel in CHANNEL=${channelList().join(",")}`);
    return;
  }
  if (shouldDebounce(paneId, as)) {
    console.log(`debounced · ${where} · ${as} was pinged for this pane under DEBOUNCE_MS ago`);
    return;
  }
  const { view, options, mainLayout, text } = remoteMessage(screen, doneBody, as);
  await pingChannels(channels, text, {
    status: as,
    options,
    where,
    describe: describeError,
    replyTo,
    sent: (channel, messageId) =>
      rememberOutbound({
        messageId,
        paneId,
        status: as,
        where,
        title: mainLayout ? MAIN_BLOCKED_TITLE : statusTitle(context, event, as),
        fingerprint: view?.fingerprint,
        options,
        channel,
        text,
        layout: mainLayout ? "main" : undefined,
        call: view?.call,
        asked: view?.asked,
      }),
  });
}

// After the wait: send, or say why not. A newer blocked event for the pane
// owns the ping now, and a dialog gone from the screen was answered.
async function pingAfterWait(started) {
  stillOwnerOrExit();
  const later = await readScreenSettled(readScreen, { sleep });
  const stillMine = blockedDelayStillMine(paneId, started);
  const verdict = blockedWaitVerdict({ stillMine, screen: later, real: stillMine && blockedIsReal(later) });
  if (verdict) {
    console.log(`not sent · ${where} · ${verdict}`);
    return;
  }
  await pingRemote(later);
}

// Who this pane is, with drover (src/lib/roles.mjs). Nothing is asked of Herdr
// while MAIN_AGENT_NAME is empty, and every pane is then handled as in 0.6.6.
// One `agent get` per hook process, here.
const settings = roleSettings();
const { role, agent } = paneRole(paneId, { settings });

// An orchestrator's or a worker's pane: the layer above answers its dialogs
// and relays its results, so neither a ping nor a panel. A dialog is written
// down for the poller, which pings only if it is still waiting past the
// threshold (src/inbound/escalation.mjs).
if (role === "supervisor" || role === "worker") {
  const plan = notifyPlan({ role, status });
  if (plan === "quiet") {
    console.log(`quiet · ${role} · ${agent.name} · ${where} · ${isDone ? "done" : status} (supervised)`);
    process.exit(0);
  }
  if (plan === "escalate") {
    const screen = await readScreenSettled(readScreen, { sleep });
    if (!blockedIsReal(screen)) {
      console.log(`skipped · ${where} · ${blockedSkipReason(screen)} · ${skipTrace(screen)}`);
      process.exit(0);
    }
    const mainKind = role === "supervisor" ? lookupAgentByName(settings.mainAgentName).kind : undefined;
    const thresholdSec = escalateAfterSec({ role, mainKind, settings });
    stillOwnerOrExit();
    const waitingOn = blockedView(screen);
    const { kept, record } = armEscalation({
      paneId,
      role,
      name: agent.name,
      kind: agent.kind,
      where,
      fingerprint: waitingOn.fingerprint,
      call: waitingOn.call,
      thresholdSec,
    });
    console.log(
      kept
        ? `escalation kept · ${role} · ${agent.name} · ${where} · the same dialog, waiting ${stuckFor(Date.now() - record.startedAt)}`
        : `escalation armed · ${role} · ${agent.name} · ${where} · pings after ${thresholdSec}s if nobody answers`,
    );
    process.exit(0);
  }
}

// A chat message sent into the main session that is still waiting for its
// answer makes this the user's conversation: a dialog in it is pinged at once,
// as a reply to that message.
const waitingChat = role === "main" ? pendingAnswers(paneId).at(-1) : undefined;
const replyToChat = waitingChat ? (channel) => (channel === waitingChat.channel ? waitingChat.messageId : undefined) : undefined;

// The turn ended and left a question asked by message: what the turn itself
// has to report goes out as for any done, when done is asked for at all. No
// done panel, though: the question's panel is what comes up.
if (askedAtEnd && eventGate(reported).go) {
  await reportTurn(reported);
}

if (status === "blocked") {
  // Herdr can fire while the pane is still redrawing, so settle the read first.
  const screen = await readScreenSettled(readScreen, { sleep });
  if (!blockedIsReal(screen)) {
    console.log(`skipped · ${where} · ${blockedSkipReason(screen)} · ${skipTrace(screen)}`);
    process.exit(0);
  }

  const delayMs = blockedDelayMs();
  // The panel gets the same gate as the chat ping: no menu on screen means
  // no buttons anywhere, only free text.
  const first = blockedView(screen);
  const { call } = first;
  // Herdr can report `blocked` again for a dialog that never went away (seen:
  // the main session's one WebFetch call, 35 s apart, two cards). The call is
  // what says it is the same dialog. A card for it that can still be pressed,
  // or a panel for it that is still open, is already in front of the user,
  // and a second one is noise; a card that was spent (refused as stale,
  // replaced) does not count, so the user is never left without one.
  const shown = alreadyShown(paneId, call);
  if (shown === "panel") {
    console.log(`not sent · ${where} · a panel for this call is already open`);
    process.exit(0);
  }
  const alreadyPinged = shown === "card";
  if (alreadyPinged) {
    console.log(`not sent · ${where} · already pinged for this call`);
  }
  const pingedAtOnce = Boolean(waitingChat) && !alreadyPinged;
  if (pingedAtOnce) {
    console.log(`blocked · ${where} · a ${waitingChat.channel} message is waiting for this session, pinging at once`);
    await pingRemote(screen, undefined, { replyTo: replyToChat });
  }
  // The phone has a card for this dialog either way: no ping after the wait.
  const phoneHasIt = pingedAtOnce || alreadyPinged;
  if (usePanel && delayMs > 0) {
    // The panel replaces the blocked wait: answer on the desktop, or let it
    // time out and fall through to the phone. If the user is (or arrives) at
    // the pane, the rest of the wait runs silently and the ping still follows.
    if (shouldDebounce(paneId, "panel:blocked")) {
      console.log(`debounced · ${where} · a blocked event for this pane is already being handled`);
      process.exit(0);
    }
    const started = markBlockedDelay(paneId);
    const outcome = await followPanel(first, delayMs);
    if (outcome === "superseded") {
      console.log(`not sent · ${where} · a newer event for this pane took the panel over`);
    }
    if (outcome === "handled" || outcome === "superseded" || outcome === "resolved") {
      process.exit(0);
    }
    if (phoneHasIt) {
      process.exit(0);
    }
    if (outcome === "unavailable" || outcome === "skipped" || outcome === "at-pane") {
      const remaining = delayMs - (Date.now() - started);
      if (remaining > 0) {
        await sleep(remaining);
      }
    }
    await pingAfterWait(started);
    process.exit(0);
  }

  if (phoneHasIt) {
    // Sent above, without the wait, or already out.
  } else if (delayMs > 0) {
    const started = markBlockedDelay(paneId);
    await sleep(delayMs);
    await pingAfterWait(started);
  } else {
    await pingRemote(screen);
  }
  if (usePanel && !shouldDebounce(paneId, "panel:blocked")) {
    await followPanel(first, undefined);
  }
  process.exit(0);
}

// The panel for a blocked dialog, kept up for as long as there is something to
// answer. A multi-question form answers one tab at a time and never leaves
// `blocked`, so Herdr sends no second event: without following it here, the
// panel would deliver one answer and vanish, leaving the rest of the form to
// the terminal. Each answer is followed by whatever question replaces it.
// What an answer that did not simply land leads to is decided in
// inbound/panel-answer.mjs (panelStep, and panelChain keeps the panel up): a
// click that did not land shows the dialog that is up now rather than closing
// on nothing, and one that found no dialog left ends it; words the dialog
// cannot take bring the same panel back with the reason under the question, so
// its buttons are still there; a question asked by message with several
// questions shows them one after another, and types nothing until the last
// has its answer. Returns "handled", "resolved", "refused" (the last answer
// was not typed and the panel will not come back again), or how the panel
// ended without an answer (see runPanel).
function followPanel(first, timeoutMs) {
  return panelChain(first, {
    where,
    reopens: MAX_FORM_ANSWERS - 1,
    show: (view) => runPanel({ options: view.options, body: panelBody(view), timeoutMs, call: view.call }),
    deliver: (typed, view) => deliverReply(paneId, typed, status, { fingerprint: view.fingerprint, call: view.call, asked: view.asked }),
    viewOf: (screen) => {
      // Another dialog is up: that is what is waiting now.
      askedNow = undefined;
      return blockedView(screen);
    },
    onStep: (step, view) => {
      printPanelStep(step);
      keepAnswers(step, view);
    },
    follow: formNext,
  });
}

// The question, and under it why the last answer was not typed, if it was not.
function panelBody(view) {
  return view.note ? `${view.body}\n\n${view.note}` : view.body;
}

// One question of a call that asks several has its answer: kept by its call
// (see lastMore).
function keepAnswers(step, view) {
  if (step.more) {
    lastMore = { ...step.more, callId: view.call?.id };
  }
}

// After an answer that went in: the question that replaces it in a form, as
// the view to show next, or nothing when the panel is done. A block with no
// dialog to watch has no form to move on, and neither has a question asked by
// message. (Nothing follows a refused approval either: panelChain does not
// ask.)
async function formNext(live, _step, room) {
  if (hookAuthoritative || live.asked) {
    return undefined;
  }
  if (!room) {
    console.log(`panel stopped following · ${where} · ${MAX_FORM_ANSWERS} answers`);
    return undefined;
  }
  const next = await nextDialog({
    read: () => readScreen(),
    status: () => currentPaneStatus(paneId),
    answered: live.fingerprint,
  });
  if (!next) {
    return undefined;
  }
  console.log(`panel follows on · ${where}`);
  // nextDialog found a dialog on screen: that is what is waiting now.
  askedNow = undefined;
  return { ...blockedView(next.screen), fingerprint: next.fingerprint };
}

// A done ping carries the agent's last answer, taken from the agent's own
// session record when Herdr knows which session the pane runs (its Claude Code
// and Codex integrations report it). That record has the answer verbatim; the
// screen has it wrapped in whatever the agent draws around it, and reading it
// off there put a new agent footer into the ping every time one appeared.
//
// The screen stays the fallback. A `done` event lands the moment the turn
// ends, which is also when the agent is repainting the pane. The blank gate
// that settles `blocked` does not catch that here: the prompt box, the rules
// and the mode footer are drawn before the turn above them, so the read comes
// back non-blank and carries nothing worth sending. What makes a done read
// usable is having a turn in it, so that is what it waits for.
//
// `as` is the done status the event reported. Returns the answer, which the
// done panel shows as well.
async function reportTurn(as) {
  let screen = "";
  let doneBody;
  // The main session's turn cut short by an API error (drover's api_error
  // rule): its session holds the previous answer, or nothing, so the ping says
  // what happened and what to answer instead.
  const apiError = role === "main" ? apiErrorLine(readPaneScreen(paneId)) : undefined;
  if (notifyPlan({ role, status: as, apiError: Boolean(apiError) }) === "api-error") {
    doneBody = apiErrorMessage(apiError);
    console.log(`done · ${where} · the turn ended on an API error: ${apiError.slice(0, 120)}`);
  } else {
    doneBody = await sessionAnswer(paneId);
    let source = "session";
    if (!doneBody) {
      source = "screen";
      // A Codex pane with no session to find: usually Codex was installed after
      // Oncall, whose own startup and install already cover the rest. Herdr's
      // server can run for days without a restart, so the integration goes in
      // now. This session started without it and is read off the screen; the
      // next one reports its session.
      if (paneAgentName(paneId) === "codex") {
        for (const line of integrationLines(ensureIntegrations())) {
          console.log(line);
        }
      }
      screen = await readScreenSettled(() => readPaneScreen(paneId, { recent: true }), { sleep, ready: (text) => Boolean(doneSnippet(text)) });
      doneBody = doneSnippet(screen);
      saveScreen("last-done-screen.txt", screen);
    }
    console.log(`done · ${where} · answer from ${source}`);
  }
  if (role === "main") {
    await mainDone(doneBody, { as, apiError });
  } else {
    await pingRemote(screen, doneBody, { as });
  }
  return doneBody;
}

if (isDone) {
  const doneBody = await reportTurn(status);
  // A done panel only reports the answer: no field, not on top, and the
  // keyboard stays where it was (panelFocus). It opens whenever a turn ends,
  // which is often while the user is typing somewhere else, and one that took
  // the caret caught the rest of their sentence as a prompt for this pane. A
  // reply still goes in from the pane itself or from the phone ping.
  if (usePanel && !shouldDebounce(paneId, "panel:done")) {
    await runPanel({ options: [], body: doneBody });
  }
} else {
  await pingRemote(readScreen());
}

// The main session's done, with drover. First the chat messages still waiting
// for an answer: each one's own turn is found in the session record (not
// "whatever ended next": a Monitor event can start the next turn before Herdr
// sees a done) and goes back as a reply to it. Then this turn itself, every
// time with MAIN_DONE_PING=always, only when it is a relay with =relay. The
// text goes out bare, without the title and location line: it is the main
// session talking (src/inbound/main-inbox.mjs, mainDonePings / sendMainPings).
async function mainDone(turnAnswer, { as, apiError }) {
  stillOwnerOrExit();
  const pings = await mainDonePings({ paneId, where, turnAnswer, apiErrorText: apiError ? turnAnswer : undefined, settings });
  if (!pings.length) {
    console.log(`quiet · main · ${where} · done (not a chat answer or relay)`);
    return;
  }
  if (!channels.length) {
    console.log(`not sent · ${where} · no paired phone channel in CHANNEL=${channelList().join(",")}`);
    return;
  }
  if (shouldDebounce(paneId, as)) {
    console.log(`debounced · ${where} · ${as} was pinged for this pane under DEBOUNCE_MS ago`);
    return;
  }
  await sendMainPings(pings, { paneId, where, title: statusTitle(context, event, as), channels, describe: describeError });
}
