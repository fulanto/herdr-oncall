import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  agentDetectionSkipped,
  askedPing,
  askedQuestion,
  blockedSnippet,
  callState,
  chatPartsDeliverable,
  chatPartsPrompt,
  chatPartsText,
  composeMessage,
  consumePairCode,
  currentPaneStatus,
  dialogChoices,
  dialogFingerprint,
  dialogTextEntry,
  envFlag,
  extractStartPayload,
  fetchedImages,
  isTestPing,
  lastTestPingAt,
  mainBlockedText,
  modeEnabled,
  nextDialog,
  openPanelFor,
  optionKeyboard,
  ownedElsewhere,
  paneStatePath,
  pasteText,
  pendingPair,
  PING_TTL_MS,
  promptBoxAtBottom,
  readPaneScreen,
  readPaneScreenAnsi,
  roleSettings,
  rolesActive,
  runHerdr,
  saveScreen,
  screenHasLiveDialog,
  screenHasOpenMenu,
  sendTelegram,
  sessionDialog,
  sessionDialogBody,
  sleep,
  stateDir,
  statusTitle,
  telegramAnswerCallback,
  textParts,
  undeliveredNote,
  upsertEnvValue,
  writeFileAtomic,
} from "../lib/index.mjs";
import { describeError } from "./poller.mjs";
import { OFF_NOTICE, inputDraft, routeChatMessage, routeToMain } from "./main-inbox.mjs";

const NAMED_KEYS = {
  enter: "enter",
  esc: "esc",
  escape: "esc",
  tab: "tab",
  space: "space",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
};

export function namedReplyKey(text) {
  const key = String(text || "")
    .trim()
    .toLowerCase();
  if (NAMED_KEYS[key]) {
    return NAMED_KEYS[key];
  }
  if (/^[a-z0-9]$/.test(key)) {
    return key;
  }
  return undefined;
}

export function classifyDelivery(liveStatus, text) {
  const status = String(liveStatus || "").toLowerCase();
  const key = namedReplyKey(text);
  if (status === "blocked") {
    if (key) {
      return { mode: "keys", keys: [key] };
    }
    return { mode: "text-enter" };
  }
  return { mode: "prompt" };
}

function outboundPath() {
  return paneStatePath("outbound.json");
}

function offsetPath() {
  return join(stateDir(), "telegram-offset");
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

// outbound.json is written by every hook that sends a ping and by the poller,
// and read by both: a whole file is put in place, never rewritten in place.
function writeJson(path, value) {
  writeFileAtomic(path, JSON.stringify(value));
}

export function pruneOutbound(store, now = Date.now()) {
  const next = {};
  for (const [id, record] of Object.entries(store || {})) {
    if (record?.paneId && Number(record.at) && now - Number(record.at) < PING_TTL_MS) {
      next[id] = record;
    }
  }
  return next;
}

// A ping is written down after it was sent, and sending waits on the network:
// a hook checked that its session owns Oncall, and `poll` in another session
// can have moved it since. The record would then go into the new owner's
// state, where the same pane id is another pane, and a reply to a done ping
// (which is checked against no dialog) would be typed into it. So it is asked
// once more here, and said when the answer is no. The ping itself is out; it
// just cannot be answered from the chat.
function movedAway(record) {
  if (!ownedElsewhere()) {
    return false;
  }
  console.log(`not recorded · ${record.where || record.paneId} · oncall moved to another herdr session while this ping was on its way`);
  return true;
}

export function rememberOutbound(record, now = Date.now()) {
  if (!record?.messageId || !record?.paneId) {
    return;
  }
  if (movedAway(record)) {
    return;
  }
  const path = outboundPath();
  const store = pruneOutbound(readJson(path, {}), now);
  store[String(record.messageId)] = {
    paneId: record.paneId,
    status: record.status,
    where: record.where,
    // The ping's own heading ("blocked · Claude"), so the next question of a
    // form can go out under the same one without the hook's event.
    title: record.title,
    // What the pane was asking when this ping went out, so a late tap can be
    // checked against the dialog it was meant for.
    fingerprint: record.fingerprint,
    options: record.options,
    channel: record.channel,
    // Only a Feishu card is ever rebuilt after it was sent, to swap its buttons
    // for what was pressed; nothing else needs the text kept around.
    text: record.channel === "feishu" && record.options?.length ? record.text : undefined,
    // "main": the main session's ping with drover, which carries no title or
    // location line; a form's next question goes out the same way.
    layout: record.layout,
    // The tool call the dialog was about, as the session records it
    // ({ agent, file, id, asks, ... }), when one could be matched: what tells
    // a redrawn dialog from a different one (staleDialog).
    call: record.call,
    // A question the agent asked by message (askedQuestion): which of the
    // call's questions this ping is about, the answers given to the ones
    // before it, and the questions themselves ({ item, answers, questions }).
    // A reply is read against what its ping showed, whatever the screen and
    // the session say by then.
    asked: record.asked,
    at: now,
  };
  writeJson(path, store);
}

// A card that can no longer be used: tapped, refused as stale, or replaced by
// a newer card for the dialog now on screen. Only a card still in use keeps
// the hook from sending another one for the same call.
export function markOutbound(messageId, patch, now = Date.now()) {
  const path = outboundPath();
  const store = pruneOutbound(readJson(path, {}), now);
  const key = String(messageId);
  if (store[key]) {
    store[key] = { ...store[key], ...patch };
    writeJson(path, store);
  }
}

// A card already out for this very call that can still be pressed: same pane,
// same call, not spent, and the call still waiting for its answer.
export function usableCardFor(paneId, callId, { now = Date.now(), state = callState } = {}) {
  if (!paneId || !callId) {
    return undefined;
  }
  const store = pruneOutbound(readJson(outboundPath(), {}), now);
  for (const [messageId, record] of Object.entries(store)) {
    if (record.paneId === paneId && record.status === "blocked" && !record.spent && record.call?.id === callId && state(record.call) === "open") {
      return { messageId, ...record };
    }
  }
  return undefined;
}

// What is already in front of the user for the call this dialog is about:
// "panel" (a panel for it is open), "card" (a card for it can still be
// pressed), or undefined, when a new one is due. Herdr can report `blocked`
// again for a dialog that never went away; only a dialog with a call to go by
// can be recognised, and a form never is (its call stays the same while its
// questions change). A question asked by message is: each of its questions has
// a ping of its own, and the one before it is spent by the time the next is out.
export function alreadyShown(paneId, call, { state = callState, openPanel = openPanelFor, now = Date.now() } = {}) {
  if (!call?.id || (call.asks && !call.waits)) {
    return undefined;
  }
  if (openPanel(paneId)?.callId === call.id) {
    return "panel";
  }
  return usableCardFor(paneId, call.id, { state, now }) ? "card" : undefined;
}

export function lookupOutbound(messageId, now = Date.now()) {
  if (messageId === undefined || messageId === null) {
    return undefined;
  }
  const store = pruneOutbound(readJson(outboundPath(), {}), now);
  const hit = store[String(messageId)];
  return hit ? { ...hit, messageId: String(messageId) } : undefined;
}

export function lastOutbound(now = Date.now()) {
  const store = pruneOutbound(readJson(outboundPath(), {}), now);
  let latest;
  for (const [messageId, record] of Object.entries(store)) {
    if (!latest || Number(record.at) > Number(latest.at)) {
      latest = { ...record, messageId };
    }
  }
  return latest;
}

export function resolveReplyTarget(message, now = Date.now()) {
  return replyTarget(message?.reply_to_message?.message_id, now);
}

// `quotedId` is the ping a reply quoted, if it quoted one: Telegram's
// reply_to_message, Feishu's parent_id.
export function replyTarget(quotedId, now = Date.now()) {
  const hit = lookupOutbound(quotedId, now);
  if (hit) {
    // This reply names the ping it answers, so it is about that ping's dialog.
    return { ...hit, explicit: true };
  }
  const latest = lastOutbound(now);
  // A bare message is about the pane, not about whatever dialog happened to be
  // on screen when the last ping went out.
  return latest ? { ...latest, explicit: false } : undefined;
}

// Which fingerprint, if any, this reply has to match. Only a reply that named
// its ping (an explicit Telegram reply, or a button tap) inherits the dialog it
// was sent for; a bare message must not be refused because that dialog is gone.
export function replyFingerprint(target) {
  return target?.explicit ? target.fingerprint : undefined;
}

// Whether a chat message is about a test ping (lib/test-ping.mjs), which is a
// ping about no pane: such a message reaches no pane and is told so, before
// any target is looked for. Returns which way it is about one, or undefined:
//   "quoted"  a reply that quotes a test ping.
//   "latest"  a message that names no ping on record, where such a message
//             goes to the pane of the latest ping (`toLatest`: everywhere but
//             with drover's BARE_MESSAGE_TARGET=main, where it goes to the
//             main session whatever was pinged), while the latest ping is a
//             test ping. "收到" typed under a test ping in Feishu quotes
//             nothing, and went into the pane of the real ping before it.
// The two are told apart because each is answered in its own words: the
// second one's sender quoted nothing, maybe hours after the test, and "this is
// a test ping" would not say what is in the way.
export function aboutTestPing(quotedId, { toLatest = true, now = Date.now() } = {}) {
  if (isTestPing(quotedId, now)) {
    return "quoted";
  }
  const latest = toLatest && !lookupOutbound(quotedId, now) && lastTestPingAt(now) > Number(lastOutbound(now)?.at ?? 0);
  return latest ? "latest" : undefined;
}

// What a message about a test ping is told, by the way it is about one.
export const TEST_PING_REPLY = {
  quoted: "This is a test ping, so nothing was sent to any pane. To answer an agent, reply to a real ping.",
  latest: "The latest ping is a test ping, so nothing was sent to any pane. To answer an agent, reply to a real ping.",
};

// The answer to a message about a test ping, in the words of the chat it is in
// (`text`). Nothing else happens to the message.
export async function answerTestPing(channel, text, log = console.log) {
  log(`not sent · ${channel.name} · the message is about a test ping, which belongs to no pane`);
  await channel.reply(text);
  return { skipped: "test-ping" };
}

export function readOffset() {
  try {
    const raw = readFileSync(offsetPath(), "utf8").trim();
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function writeOffset(value) {
  mkdirSync(dirname(offsetPath()), { recursive: true });
  writeFileSync(offsetPath(), `${value}\n`, "utf8");
}

export function herdrFailed(result) {
  return Boolean(result?.error) || result?.status !== 0;
}

export function herdrErrorText(result) {
  return (
    result?.stderr?.trim() ||
    result?.stdout?.trim() ||
    result?.error?.message ||
    "herdr failed"
  );
}

export function isAgentBlockedError(result) {
  return `${result?.stderr || ""} ${result?.stdout || ""}`.toLowerCase().includes("agent_blocked");
}

// A Telegram button lives forever; the dialog it belonged to does not. Before
// any keypress, check that the pane is still asking the same question — a "1"
// meant for "delete the draft?" must not land on whatever dialog is up now.
// The gate is the *ping's* status, not the live one: only a blocked ping is
// about a dialog, while `pane get` lags often enough that a pane it still calls
// `working` can already have the next dialog drawn on it.
//
// "The same question" is decided by the tool call the dialog is about when the
// ping recorded one (`deps.call`), and by the screen's fingerprint otherwise.
// The fingerprint alone refused a real tap: the main session's WebFetch dialog
// stayed up, unanswered, while the fingerprint moved (a dialog whose question
// re-wraps when the pane changes width hashes differently), the tap was called
// stale and the card died with no way left to answer from the phone. The call
// does not move: while it has no result, its dialog has not been answered. A
// form is still judged by the fingerprint, since one call asks every question
// of the form in place.
//
// Returns undefined to go ahead, or a herdr-shaped failure with `stale: true`,
// `reason` ("changed": a dialog is up but not this one, or which one cannot be
// told; "gone": no dialog left, it was answered) and the `screen` it was read
// from, so the caller can offer what is up now instead.
export function staleDialog(paneId, pingStatus, fingerprint, deps = {}) {
  const call = deps.call;
  if (!fingerprint && !call?.id) {
    return undefined;
  }
  const status = String(pingStatus || "").toLowerCase();
  if (status && status !== "blocked" && status !== "unknown") {
    return undefined;
  }
  const read = deps.readScreen ?? ((id) => readPaneScreen(id, {}, deps.run ?? runHerdr));
  const screen = read(paneId);
  if (!String(screen || "").trim()) {
    // Cannot read the pane at all: the old behaviour is still the safer one,
    // because refusing every reply when herdr hiccups is worse than sending.
    console.log(`fingerprint unverified · ${paneId}`);
    return undefined;
  }
  const dialogUp = screenHasLiveDialog(screen) || screenHasOpenMenu(screen);
  const refuse = (reason) => ({ status: 1, stale: true, reason, screen, stderr: "dialog changed since this ping" });
  const byCall = callVerdict(paneId, call ?? {}, screen, dialogUp, deps);
  if (byCall) {
    return byCall === "same" ? undefined : refuse(byCall);
  }
  if (!fingerprint) {
    return undefined;
  }
  if (screenHasLiveDialog(screen) && dialogFingerprint(screen) === fingerprint) {
    return undefined;
  }
  return refuse(dialogUp ? "changed" : "gone");
}

// What the ping's call says about the dialog on screen: "same" (it is still
// that call's, go ahead), "changed" or "gone" (refuse, see staleDialog), or
// nothing when the call cannot tell and the fingerprint decides: a form, a
// ping with no call, a record that cannot be read, a screen that names no
// call.
function callVerdict(paneId, call, screen, dialogUp, deps) {
  const stateOf = deps.callState ?? callState;
  const left = dialogUp ? "changed" : "gone";
  if (call.waits) {
    // A question Codex asked by message draws no dialog, so the screen has
    // nothing to compare. Its session says whether it was answered: by a user
    // message after it, and by nothing else (callState).
    return stateOf(call) === "answered" ? left : "same";
  }
  if (!call.id || call.asks) {
    return undefined;
  }
  const state = stateOf(call);
  if (state === "answered") {
    return left;
  }
  return state === "open" ? openCallVerdict(paneId, call, screen, dialogUp, deps) : undefined;
}

// The call has no result yet, so its dialog has not been answered. Two calls
// can be open at once (one approved and still running); the dialog up must be
// this call's. When the screen names no call at all, the fingerprint decides.
function openCallVerdict(paneId, call, screen, dialogUp, deps) {
  if (!dialogUp) {
    return "gone";
  }
  const onScreen = (deps.screenCall ?? ((text) => sessionDialog(paneId, text, { run: deps.run ?? runHerdr })?.call))(screen);
  if (onScreen?.id === call.id) {
    return "same";
  }
  return onScreen?.id ? "changed" : undefined;
}

// How a reply is typed depends on whether something is waiting for a keypress,
// and Herdr's status is not always the one to ask: it has called a pane `done`,
// then `idle`, with Claude Code's multi-question form still open. `agent prompt`
// on a pane Herdr thinks is idle submits the text — types it *and* presses
// Enter — so a "1" picks the first choice, the form moves on to its next tab,
// and the Enter answers that one too. A menu on screen overrules the status.
function deliveryStatus(paneId, live, fallbackStatus, deps) {
  if (live === "blocked") {
    return live;
  }
  const read = deps.readScreen ?? ((id) => readPaneScreen(id, {}, deps.run ?? runHerdr));
  if (screenHasOpenMenu(read(paneId))) {
    return "blocked";
  }
  return live || fallbackStatus || "unknown";
}

// A dialog takes keys or a typed answer; an image is neither, and typing its
// path into a dialog would submit the path as the answer. So a message that
// carries an image never goes into a dialog, by any of the ways below that
// type into one, and nothing of it is typed: the words of such a message are
// written around the image, not as an answer on their own.
function imageIntoDialog() {
  return { status: 1, refused: "image", stderr: "a dialog takes words or a button, not an image" };
}

// A reply that was not typed anywhere, and why (`refused`):
//   "dialog"        the dialog on screen is not one words can be typed into
//                   (see dialogTextEntry): its buttons still work
//   "no-dialog"     herdr says the pane is waiting, and nothing on screen or
//                   in the session says for what
//   "draft"         the answer to a question asked by message goes in through
//                   the prompt box, which holds unsent text (`draft`)
//   "other-dialog"  the reply names a question asked by message, and a dialog
//                   has come up in front of it (`screen`)
//   "unfolded"      a question asked by message is folded out on the terminal
//                   and its call asks more than one: what is typed there
//                   answers the one shown, not the call
// The ping it answered is not used up by any of them.
function refusal(refused, stderr, more = {}) {
  return { status: 1, refused, stderr, ...more };
}

const SUBMIT = ["enter"];

function sendKeys(paneId, keys, run) {
  return run(["pane", "send-keys", paneId, ...keys]);
}

// Each step in turn, stopping at the first one herdr refuses.
function inOrder(steps) {
  let result = { status: 0, stdout: "" };
  for (const step of steps) {
    result = step();
    if (herdrFailed(result)) {
      return result;
    }
  }
  return result;
}

// After the key that refuses an approval, the words are the next message, and
// that message is a prompt: herdr turns a prompt away while it still calls the
// pane blocked, and typed any earlier the words would land in the dialog.
// The refusal ends the turn, and for a moment herdr calls that working (two
// runs against Codex 0.173.0: idle 0.7 s after the key in one, still working
// at 0.3 s in the other); a prompt sent then would be held as one that
// interrupts a turn, so the words wait that moment out, up to
// DECLINE_SETTLE_TRIES more reads.
// `toMain` takes the words when the pane is the main session (finishDelivery),
// which gets every message from a chat the same way, prefix and all.
const DECLINE_POLL_MS = 250;
const DECLINE_TRIES = 40;
const DECLINE_SETTLE_TRIES = 12;

async function declineThenTell(paneId, text, key, { run, read, wait, toMain }) {
  const pressed = sendKeys(paneId, [key], run);
  if (herdrFailed(pressed)) {
    return pressed;
  }
  let settling = 0;
  for (let attempt = 0; attempt < DECLINE_TRIES; attempt++) {
    await wait(DECLINE_POLL_MS);
    const status = currentPaneStatus(paneId, run);
    if (status === "blocked" || dialogTextEntry(read(paneId))) {
      continue;
    }
    if (status === "working" && settling++ < DECLINE_SETTLE_TRIES) {
      continue;
    }
    const told = toMain ? await toMain(text, "已拒绝。") : run(["agent", "prompt", paneId, text]);
    return { ...told, declined: true };
  }
  return { status: 1, declined: true, stderr: "the pane is still waiting on something, so the words were not sent" };
}

// Words into the dialog on screen, by the way measured on its kind (see
// dialogTextEntry). "question" is how it always was. The rest were typed the
// same way and each went wrong in its own way: Codex's question form kept the
// digits and dropped the rest, or left it in the prompt box; its approval and
// Claude Code's permission dialog took the letters for shortcuts, and words
// with none of them in were answered by the Enter, on the first choice, which
// approves.
async function typeIntoDialog(paneId, text, entry, { run, read, wait, toMain }) {
  const paste = () => pasteText(paneId, text, run);
  const submit = () => sendKeys(paneId, SUBMIT, run);
  const toLast = entry.down ? [() => sendKeys(paneId, Array(entry.down).fill("down"), run)] : [];
  switch (entry.kind) {
    case "question":
      return inOrder([() => run(["pane", "send-text", paneId, text]), submit]);
    case "multiselect":
      return inOrder([paste, submit, submit]);
    case "notes":
      return inOrder([...toLast, paste, submit]);
    case "amend": {
      const told = inOrder([...toLast, () => sendKeys(paneId, ["tab"], run), paste, submit]);
      return herdrFailed(told) ? told : { ...told, declined: true };
    }
    case "decline":
      return declineThenTell(paneId, text, entry.key, { run, read, wait, toMain });
    default:
      return refusal("dialog", "this dialog takes its buttons, not typed words");
  }
}

// What a reply to a question Codex asked by message stands for: a digit is the
// choice with that number, anything else is the answer as typed.
function askedAnswer(question, text) {
  const key = namedReplyKey(text);
  return (key && /^[1-9]$/.test(key) ? question?.options?.[Number(key) - 1] : undefined) ?? text;
}

// A message into a pane where a question Codex asked by message is waiting
// (askedQuestion). Folded up it is answered from the prompt box, folded out
// where it stands, and both take a paste followed by Enter. Keys are no use
// here: a digit typed at the folded-up question lands in the prompt box and
// stays there, so a choice goes in as its own words.
//
// The first message from the prompt box answers the call as a whole, however
// many questions it asks. Folded out, what is typed answers the one question
// shown, so a message for a call that asks several (`several`) is not typed
// there.
function underQuestion(paneId, message, screen, options, several) {
  const run = options.run ?? runHerdr;
  if (promptBoxAtBottom(screen)) {
    const draft = (options.inputDraft ?? ((id) => inputDraft(readPaneScreenAnsi(id, run))))(paneId);
    if (draft) {
      return refusal("draft", "the prompt box holds unsent text", { draft });
    }
  } else if (several) {
    return refusal("unfolded", "the question is folded out on the terminal and its call asks more than one");
  }
  return inOrder([() => pasteText(paneId, message, run), () => sendKeys(paneId, SUBMIT, run)]);
}

// A reply to the ping of a question Codex asked by message (`options.asked`,
// what that ping recorded: { item, answers, questions }). The reply answers
// that one question; a call that asks several has a ping for each, and until
// the last one is answered nothing is typed and `more` says what to ask next.
// Then the answers go in as one message, each under its question, because one
// message is what answers the call.
//
// Where the message goes does not depend on the turn still running. The tool's
// contract is that the reply arrives as a new message: Codex takes the
// question off the screen when the turn ends, and the answer is still wanted.
// So with a dialog in front, nothing is typed (it would land in the dialog);
// `options.toMain` takes the message when the ping was the main session's
// (finishDelivery: the same road as any chat message, prefix, inbox and all);
// otherwise it is pasted under the question while herdr calls the pane
// blocked, and sent as a prompt once it does not.
async function answerCard(paneId, text, live, fallbackStatus, options) {
  const run = options.run ?? runHerdr;
  const read = options.readScreen ?? ((id) => readPaneScreen(id, {}, run));
  if (options.images) {
    return imageIntoDialog();
  }
  const { more, message, several } = callAnswer(options.asked, text);
  if (more) {
    return { status: 0, stdout: "", more };
  }
  const waiting = () => answerWhileBlocked(paneId, message, several, read(paneId), options);
  if (deliveryStatus(paneId, live, fallbackStatus, options) === "blocked") {
    return waiting();
  }
  if (options.toMain) {
    return options.toMain(message);
  }
  const prompted = run(["agent", "prompt", paneId, message]);
  return isAgentBlockedError(prompted) ? waiting() : prompted;
}

// This reply as one more answer to the call's questions: `more` (what the
// next ping records) while a question is still to be asked, else the `message`
// that answers the call, a line per question when it asked `several`.
function callAnswer(asked, text) {
  const item = asked.item ?? 0;
  const answers = [...(asked.answers ?? []), askedAnswer(asked.questions[item], text)];
  if (answers.length < asked.questions.length) {
    return { more: { ...asked, item: item + 1, answers } };
  }
  const several = asked.questions.length > 1;
  return { several, message: several ? asked.questions.map((question, index) => `${question.title} → ${answers[index]}`).join("\n") : answers[0] };
}

// The answer to a question asked by message, for a pane herdr calls blocked.
function answerWhileBlocked(paneId, message, several, screen, options) {
  if (dialogTextEntry(screen)) {
    return refusal("other-dialog", "a dialog has come up in front of the question", { screen });
  }
  if (options.toMain) {
    return options.toMain(message);
  }
  const open = (options.askedQuestion ?? askedQuestion)(paneId, { run: options.run ?? runHerdr });
  if (open?.call.id !== options.call.id) {
    return refusal("no-dialog", "herdr calls the pane blocked, and the question is not what it waits on");
  }
  return underQuestion(paneId, message, screen, options, several);
}

// A reply for a pane where something is waiting. A key is a key, as it always
// was. Words go by what is waiting: the dialog on screen (typeIntoDialog), or
// the question Codex asked by message, which draws no dialog and takes the
// message as its answer (underQuestion). With neither, herdr calls the pane
// blocked and nothing says for what, and nothing is typed: whatever is up
// would read the characters as its keys. The one exception is an agent whose
// state an integration reports (Herdr 0.9.0: Pi, OpenCode and the like): it
// draws no menu at all, waits for words, and gets them as before.
//
// A reply to the ping of such a question never gets here (answerCard).
async function intoWaiting(paneId, text, options) {
  const run = options.run ?? runHerdr;
  const read = options.readScreen ?? ((id) => readPaneScreen(id, {}, run));
  const screen = read(paneId);
  const key = namedReplyKey(text);
  const entry = dialogTextEntry(screen);
  if (options.images) {
    return imageIntoDialog();
  }
  if (entry) {
    return intoDialog(paneId, text, entry, key, { run, read, wait: options.wait ?? sleep, toMain: options.toMain });
  }
  const asked = (options.askedQuestion ?? askedQuestion)(paneId, { run });
  if (asked) {
    // The message as it was written: it names no question, and one message
    // answers the call.
    return underQuestion(paneId, text, screen, options, asked.questions.length > 1);
  }
  return withNothingUp(paneId, text, key, options, run);
}

// herdr calls the pane blocked, and neither a dialog nor a question says for
// what.
function withNothingUp(paneId, text, key, options, run) {
  if (key) {
    return sendKeys(paneId, [key], run);
  }
  if ((options.detectionSkipped ?? agentDetectionSkipped)(paneId, run)) {
    return inOrder([() => run(["pane", "send-text", paneId, text]), () => sendKeys(paneId, SUBMIT, run)]);
  }
  return refusal("no-dialog", "herdr calls the pane blocked, and no dialog was recognised on its screen");
}

// Into the dialog on screen. A single character is a key only where the dialog
// takes it for one: checkboxes tick on a digit, which answers nothing, and a
// field that is being typed in takes it as text. There it is words like any
// other.
function intoDialog(paneId, text, entry, key, { run, read, wait, toMain }) {
  const wordsHere = entry.kind === "multiselect" || entry.typing;
  if (key && !(key.length === 1 && wordsHere)) {
    return sendKeys(paneId, [key], run);
  }
  return typeIntoDialog(paneId, text, entry, { run, read, wait, toMain });
}

// `options.prompt` is what `agent prompt` sends when it is not `text` (a chat
// message with its images as path lines); `options.images` counts the images
// it carries, which keeps it out of any dialog. Beyond herdr's own result, the
// answer can say `stale` (staleDialog), `refused` (nothing was typed, see
// refusal), `declined` (an approval was refused and the words handed to the
// agent as what to do instead), `more` (answerCard: the next question of the
// call is due) or `routed` (`options.toMain` took the words as a message for
// the main session: answerCard, or after a refused approval).
export async function deliverReply(paneId, text, fallbackStatus, options = {}) {
  const run = options.run ?? runHerdr;
  const live = currentPaneStatus(paneId, run);
  const stale = staleDialog(paneId, fallbackStatus, options.fingerprint, options);
  if (stale) {
    return stale;
  }
  if (options.call?.waits && options.asked?.questions?.length) {
    return answerCard(paneId, text, live, fallbackStatus, options);
  }
  if (deliveryStatus(paneId, live, fallbackStatus, options) === "blocked") {
    return intoWaiting(paneId, text, options);
  }
  const prompted = run(["agent", "prompt", paneId, options.prompt ?? text]);
  if (isAgentBlockedError(prompted)) {
    // Herdr just contradicted `pane get`: the pane is blocked after all, so the
    // status we checked against was stale. Verify the dialog before typing,
    // otherwise this fallback is a hole straight through the fingerprint.
    const stale = staleDialog(paneId, fallbackStatus, options.fingerprint, options);
    if (stale) {
      return stale;
    }
    return intoWaiting(paneId, text, options);
  }
  return prompted;
}

export const REPLY_HELP = "Blocked: tap a choice or type one. Done: send a new instruction.";
export const NO_TARGET = "Reply to a ping so I know which pane.";

// What the delivery path needs from a chat channel: `reply` for an ack, and
// `ping` for a new question with its choices, returning the message id later
// replies will name. Telegram's is built from `deps.send` so the tests can
// record it; Feishu's lives in inbound/feishu.mjs.
export function telegramChannel(deps = {}) {
  const send = deps.send ?? sendTelegram;
  return {
    name: "telegram",
    reply: (text) => send(deps.token, deps.chatId, text, { forceReply: false }),
    ping: (text, { options = [] } = {}) =>
      send(deps.token, deps.chatId, text, {
        forceReply: options.length === 0,
        replyMarkup: optionKeyboard(options),
      }),
  };
}

// `deps` carries the Telegram and herdr edges (`send`, `answer`, `run`) so the
// whole path can be exercised without a network or a live pane; the poller
// passes only the token and chat id and gets the real ones.
export async function handleTelegramUpdate(update, deps = {}) {
  const { token, chatId } = deps;
  const send = deps.send ?? sendTelegram;
  if (update?.callback_query) {
    return handleCallback(update.callback_query, deps);
  }
  const message = update?.message;
  if (!message?.text) {
    return { skipped: "no-text" };
  }
  const text = message.text.trim();
  const paired = await maybePair(message, text, token, send);
  if (paired) {
    return paired;
  }
  if (!chatId || String(message.chat?.id) !== String(chatId)) {
    return { skipped: "chat" };
  }
  const channel = telegramChannel(deps);
  if (!text) {
    return { skipped: "command" };
  }
  // With drover: commands, the off switch, and a line to the main session.
  const settings = deps.settings ?? roleSettings();
  if (rolesActive(settings)) {
    return routeChatMessage(textParts(text), {
      channel,
      quotedId: message.reply_to_message?.message_id,
      messageId: message.message_id,
      settings,
      run: deps.run,
      wait: deps.wait,
      now: deps.now,
      enabled: deps.enabled,
      setEnabled: deps.setEnabled,
      channelFor: deps.channelFor,
      deps,
    });
  }
  if (text.startsWith("/")) {
    if (text === "/start" || text.startsWith("/start@") || text === "/help") {
      await channel.reply(REPLY_HELP);
    }
    return { skipped: "command" };
  }
  const testPing = aboutTestPing(message.reply_to_message?.message_id);
  if (testPing) {
    return answerTestPing(channel, TEST_PING_REPLY[testPing]);
  }
  const target = resolveReplyTarget(message);
  if (!target?.paneId) {
    await channel.reply(NO_TARGET);
    return { skipped: "no-target" };
  }
  return finishDelivery(target, textParts(text), { ...deps, channel });
}

async function maybePair(message, text, token, send = sendTelegram) {
  const looksLikePair = Boolean(extractStartPayload(text)) || Boolean(pendingPair() && /^[A-Z0-9]{6,12}$/i.test(text));
  if (!looksLikePair) {
    return undefined;
  }
  const result = consumePairCode(text);
  const chat = message.chat?.id;
  if (!result.ok) {
    if (chat && result.reason !== "no-pending") {
      await send(token, chat, "pair code mismatch or expired. run pair on the host again.", {
        forceReply: false,
      });
    }
    return { skipped: `pair-${result.reason}` };
  }
  if (!chat) {
    return { skipped: "pair-no-chat" };
  }
  const envPath = upsertEnvValue("TELEGRAM_CHAT_ID", chat);
  await send(token, chat, "paired · this machine will send oncall here", { forceReply: false });
  console.log(`paired chat=${chat} env=${envPath}`);
  return { ok: true, paired: String(chat) };
}

async function handleCallback(query, deps) {
  const { token, chatId } = deps;
  const answer = deps.answer ?? telegramAnswerCallback;
  const chat = query?.message?.chat?.id ?? query?.from?.id;
  if (chat !== undefined && String(chat) !== String(chatId) && String(query?.from?.id) !== String(chatId)) {
    console.log(`callback chat mismatch got=${chat} want=${chatId}`);
    return { skipped: "chat" };
  }
  const text = String(query?.data || "").trim();
  if (!text) {
    return { skipped: "no-data" };
  }
  const channel = telegramChannel(deps);
  // With drover, off means nothing from the chat reaches a pane, taps included.
  if (rolesActive(deps.settings ?? roleSettings()) && !(deps.enabled ?? modeEnabled())) {
    await answer(token, query.id, "oncall is off");
    await channel.reply(OFF_NOTICE);
    return { skipped: "off" };
  }
  // A tap always names its own message, so an id we do not know is not a reason
  // to fall back to the most recent ping and press a key into some other pane.
  const record = lookupOutbound(query?.message?.message_id);
  const target = record ? { ...record, explicit: true } : undefined;
  console.log(`callback data=${text} pane=${target?.paneId || "none"}`);
  await answer(token, query.id, target?.paneId ? "sending" : "no pane");
  if (!target?.paneId) {
    await channel.reply("no pane mapped for that button");
    return { skipped: "no-target" };
  }
  return finishDelivery(target, textParts(text), { ...deps, channel });
}

// The message's images fetched (`fetchImages`, when it has any to fetch), and
// the parts back when there is anything to type in. When there is not (an
// image that could not be fetched and no words, a post that was only a video),
// the user is told what did not make it, and undefined comes back.
export async function readyChatParts(parts, { fetchImages, channel }) {
  const ready = fetchImages && parts.some((part) => part.type === "image") ? await fetchImages(parts) : parts;
  if (chatPartsDeliverable(ready)) {
    return ready;
  }
  await channel.reply(`没送进去：${undeliveredNote(ready) || "消息里没有能送的内容"}`);
  return undefined;
}

// What the user is told when a reply was not typed anywhere (deliverReply's
// `refused`), and the same for the log. The ping it answered was not used up:
// it can still be tapped, or quoted again.
export function refusedNotice(result) {
  switch (result.refused) {
    case "image":
      return { text: "确认框只能用文字或按钮回答，这条带图片，没送", log: "a dialog is up and the message carries an image" };
    case "dialog":
      return { text: "这个确认框不能用文字回答，请点按钮", log: "the dialog on screen takes its buttons, not typed words" };
    case "draft":
      return {
        text: `终端输入框里有没发出的内容「${shortDraft(result.draft)}」，回答要从那里送进去，这条没送；回到电脑清掉或发出它以后再回一次`,
        log: "the prompt box the answer goes through holds unsent text",
      };
    case "other-dialog":
      return { text: "屏幕上现在是另一个确认框，这条没送；先处理那一个，再回这条", log: "a dialog has come up in front of the question" };
    case "unfolded":
      return {
        text: "这个提问在终端上展开着，里面不止一题，这条没送；请回到电脑上答，或者把它收起后再回这条",
        log: "the question is folded out on the terminal and its call asks more than one",
      };
    default:
      return {
        text: "herdr 说这个 pane 在等确认，但屏幕上没认出确认框，这条没送；请回到电脑看一下",
        log: "herdr calls the pane blocked and no dialog was recognised on its screen",
      };
  }
}

function shortDraft(text, limit = 40) {
  const chars = Array.from(String(text ?? "").replace(/\s+/g, " ").trim());
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : chars.join("");
}

// What deliverReply is handed for a chat reply: what the reply is checked
// against, and every edge the caller passed in.
function replyDelivery(target, parts, deps) {
  const settings = deps.settings ?? roleSettings();
  return {
    fingerprint: replyFingerprint(target),
    call: target.explicit ? target.call : undefined,
    // A reply to the ping of a question asked by message (answerCard).
    asked: target.explicit && target.call?.waits ? target.asked : undefined,
    // Words that become a message for the main session (the answer to such a
    // question, or what to do instead of a command that was refused) go the
    // way every chat message for it does.
    toMain:
      target.layout === "main" && rolesActive(settings)
        ? (message, lead) => answerToMain(target, message, { ...deps, settings, lead })
        : undefined,
    run: deps.run,
    wait: deps.wait,
    callState: deps.callState,
    screenCall: deps.screenCall,
    askedQuestion: deps.askedQuestion,
    detectionSkipped: deps.detectionSkipped,
    prompt: chatPartsPrompt(parts),
    images: fetchedImages(parts),
  };
}

// A ping that named itself has had its answer, and cannot be pressed again.
function spend(target) {
  if (target.explicit && target.messageId) {
    markOutbound(target.messageId, { spent: "sent" });
  }
}

// The words went the main session's way (`routed` is what routeToMain made of
// them, and it has already told the chat). Typed in, or kept in the main
// session's inbox to go in when it can: either way this ping has had its
// answer. A dialog that was refused is gone whatever became of the words.
function routedOutcome(target, result) {
  const { routed } = result;
  const declined = Boolean(result.declined);
  if (routed.delivered || routed.stashed || declined) {
    spend(target);
  }
  if (declined) {
    console.log(`declined · ${target.where || target.paneId} · the words ${routedFate(routed)}`);
  }
  return { ok: Boolean(routed.delivered), paneId: target.paneId, routed, ...(declined ? { declined: true } : {}) };
}

function routedFate(routed) {
  if (routed.delivered) {
    return "went to the main session as a message";
  }
  return routed.stashed ? "wait in the main session's inbox" : "did not go in";
}

// Nothing was typed anywhere: the chat is told why, and the ping was not used
// up, so a card that was tapped gets its buttons back. A dialog standing in
// front of the question gets a card of its own.
async function answerRefused(target, result, deps) {
  const where = target.where || target.paneId;
  const notice = refusedNotice(result);
  console.log(`refused · ${where} · ${notice.log}`);
  if (result.refused === "other-dialog") {
    return offerDialogInFront(target, result.screen, notice, deps);
  }
  await deps.ack(`${notice.text} · ${where}`, { usable: true });
  return { ok: false, refused: result.refused, paneId: target.paneId };
}

// Words on an approval refused it: whether the words then went in is said
// apart from that, since the dialog is gone either way.
async function ackDeclined(where, result, ok, ack) {
  console.log(`declined · ${where} · ${ok ? "the words went in as what to do instead" : `the words did not go in: ${herdrErrorText(result)}`}`);
  await ack(ok ? `已拒绝，并把你的话交给了 agent · ${where}` : `已拒绝，但你的话没送进去 · ${where}\n${herdrErrorText(result)}`);
}

// `sent`, with what of the message did not make it, or `failed` with herdr's
// reason.
function deliveredAck(where, parts, result, ok) {
  const missing = undeliveredNote(parts);
  return ok ? `sent · ${where}${missing ? `\n${missing}` : ""}` : `failed · ${where}\n${herdrErrorText(result)}`;
}

// The key or the words went to herdr: the ping is spent when they landed (a
// dialog that was refused is gone whether or not the words followed it), and
// the chat hears what happened.
async function ackDelivered(target, parts, result, ack) {
  const where = target.where || target.paneId;
  const ok = !herdrFailed(result);
  const declined = Boolean(result?.declined);
  if ((ok || declined) && target.status === "blocked") {
    spend(target);
  }
  if (declined) {
    await ackDeclined(where, result, ok, ack);
  } else {
    await ack(deliveredAck(where, parts, result, ok));
  }
  const outcome = { ok, paneId: target.paneId, mode: classifyDelivery(target.status, chatPartsText(parts)).mode };
  if (declined) {
    outcome.declined = true;
  }
  return outcome;
}

// Delivers a chat message (its parts, see lib/chat-images.mjs) into its pane
// and acks it. `deps.channel` is where the ack and any follow-on question go;
// `deps.ack` overrides only the ack, for a channel that reports on the message
// tapped rather than with a new one.
//
// The ack says what happened and nothing more: `sent` only when the words or
// the key went where an answer goes. Words on an approval refuse it (a
// decision the user made: words cannot approve) and say so; a reply that
// could not be typed says why, and leaves its ping usable.
export async function finishDelivery(target, parts, deps) {
  const acking = { ...deps, ack: deps.ack ?? deps.channel.reply };
  // Which question this reply is about to answer, read before it lands, so the
  // one that replaces it can be told apart from it afterwards.
  const answered = target.status === "blocked" ? liveDialog(target.paneId, deps) : undefined;
  const result = await deliverReply(target.paneId, chatPartsText(parts), target.status, replyDelivery(target, parts, acking));
  if (result?.stale) {
    return answerStale(target, result, acking);
  }
  if (result?.more) {
    return askNext(target, result.more, acking);
  }
  if (result?.routed) {
    return routedOutcome(target, result);
  }
  if (result?.refused) {
    return answerRefused(target, result, acking);
  }
  const outcome = await ackDelivered(target, parts, result, acking.ack);
  // What is followed is a form moving to its next question in place, which
  // herdr reports nothing for. A refused approval has no next question: the
  // agent goes back to work on what it was told, and a dialog it raises then
  // is a new blocked event, pinged by the hook. Followed here, the lines the
  // agent prints about the refusal ("Setting permissions … Not run · rejected")
  // were read as a prompt and pinged as one.
  if (outcome.ok && answered && !outcome.declined && (await followForm(target, answered, deps))) {
    outcome.followed = true;
  }
  return outcome;
}

// The words for the main session, as the message they are: the road every chat
// message for the main session takes (routeToMain), so it carries the chat's
// prefix, waits in the inbox while the session cannot take it, and its answer
// comes back as a reply. What routeToMain tells the chat is said through
// `ack`, so a card that was tapped reports on itself, after `deps.lead` (what
// already happened: an approval was refused).
async function answerToMain(target, message, deps) {
  let said = false;
  const lead = deps.lead ?? "";
  const channel = {
    ...deps.channel,
    reply: async (text) => {
      said = true;
      return deps.ack(`${lead}${text}`);
    },
  };
  const outcome = await routeToMain(textParts(message), {
    channel,
    messageId: deps.messageId ?? target.messageId,
    settings: deps.settings,
    run: deps.run,
    now: deps.now,
    log: deps.log,
  });
  if (!said) {
    // The one case routeToMain leaves to the poller: the main session's name
    // is missing for the moment.
    await deps.ack(`${lead}${outcome.stashed ? "已暂存，主会话能接收时自动送" : "没送进去"}`);
  }
  return { status: 0, stdout: "", routed: outcome };
}

// One question of a call that asks several has its answer (`more`: which one
// is next, and the answers so far). Nothing was typed: the call is answered by
// one message, once the last question has its answer. This ping is done with,
// and the next question goes out as its own, on the same channel, under the
// same heading.
async function askNext(target, more, deps) {
  const { channel, ack } = deps;
  const where = target.where || target.paneId;
  const count = more.questions.length;
  if (target.messageId) {
    markOutbound(target.messageId, { spent: "sent" });
  }
  console.log(`noted · ${where} · question ${more.item} of ${count} has its answer, asking the next`);
  await ack(`记下了，这是第 ${more.item}/${count} 题；答完最后一题一起送进去 · ${where}`);
  const next = askedPing(more.questions, more.item);
  const title = target.title || statusTitle({}, {}, "blocked");
  const message = target.layout === "main" ? mainBlockedText(next.body) : composeMessage(title, where, "blocked", next.body);
  try {
    const messageId = await channel.ping(message, { options: next.options });
    rememberOutbound({
      messageId,
      paneId: target.paneId,
      status: "blocked",
      where: target.where,
      title,
      options: next.options,
      channel: channel.name,
      text: message,
      layout: target.layout,
      call: target.call,
      asked: more,
    });
  } catch (error) {
    console.error(`next question failed · ${where}: ${describeError(error)}`);
    await channel.reply(`下一题没发出去（${describeError(error)}），请回到电脑处理`).catch(() => {});
    return { ok: false, more: true, paneId: target.paneId };
  }
  return { ok: true, more: true, paneId: target.paneId };
}

// The dialog on `screen` and the card for it that can still be pressed, if it
// has one.
function dialogOnScreen(target, screen, deps) {
  const dialog = sessionDialog(target.paneId, screen, { run: deps.run ?? runHerdr });
  const existing = dialog?.call?.id ? usableCardFor(target.paneId, dialog.call.id, { state: deps.callState ?? callState }) : undefined;
  return { dialog, existing };
}

// A card for the dialog on `screen`, under the heading of the ping `target`.
// Throws when it could not be sent.
async function sendDialogCard(target, screen, dialog, deps) {
  const { channel } = deps;
  const where = target.where || target.paneId;
  const title = target.title || statusTitle({}, {}, "blocked");
  const options = dialogChoices(screen);
  let body = dialog?.body;
  if (!body) {
    saveScreen("last-blocked-screen.txt", screen);
    body = blockedSnippet(screen);
  }
  const message = target.layout === "main" ? mainBlockedText(body) : composeMessage(title, where, "blocked", body);
  const messageId = await channel.ping(message, { options });
  rememberOutbound({
    messageId,
    paneId: target.paneId,
    status: "blocked",
    where: target.where,
    title,
    fingerprint: dialogFingerprint(screen),
    options,
    channel: channel.name,
    text: message,
    layout: target.layout,
    call: dialog?.call,
  });
}

// A reply to a question asked by message found a dialog in front of it. herdr
// has called the pane blocked since the question was asked, so it fired no
// event for that dialog and nobody was pinged about it: the answer stays
// untyped, its ping stays usable, and the dialog gets a card now, unless it
// has one.
async function offerDialogInFront(target, screen, notice, deps) {
  const { channel, ack } = deps;
  const where = target.where || target.paneId;
  const outcome = { ok: false, refused: "other-dialog", paneId: target.paneId };
  const { dialog, existing } = dialogOnScreen(target, screen, deps);
  if (existing) {
    await ack(`${notice.text} · ${where}\n那个确认框已经有一张卡片了，请点那一张`, { usable: true });
    return outcome;
  }
  await ack(`${notice.text} · ${where}\n那个确认框的卡片在下面`, { usable: true });
  try {
    await sendDialogCard(target, screen, dialog, deps);
    return { ...outcome, offered: true };
  } catch (error) {
    console.error(`card for the dialog in front failed · ${where}: ${describeError(error)}`);
    await channel.reply(`那个确认框的卡片没发出去（${describeError(error)}），请回到电脑处理`).catch(() => {});
    return outcome;
  }
}

// A reply that was not pressed must not leave the user with a dead card. The
// card it came from is spent either way. With a dialog still up (a different
// one, or one that cannot be told from the screen), a new card for it goes
// out at once, so there is always something to press; with no dialog left,
// the old card says the question was already dealt with, and that is the one
// case where nothing to press is right.
async function answerStale(target, result, deps) {
  const { channel, ack } = deps;
  const where = target.where || target.paneId;
  if (target.messageId) {
    markOutbound(target.messageId, { spent: "stale" });
  }
  if (result.reason !== "changed") {
    console.log(`stale · ${where} · the dialog was already answered, not sent`);
    await ack(`这个确认已经处理过了 · ${where}`);
    return { ok: false, stale: true, handled: true, paneId: target.paneId };
  }
  const screen = result.screen;
  const { dialog, existing } = dialogOnScreen(target, screen, deps);
  if (existing) {
    console.log(`stale · ${where} · dialog changed, not sent; it already has a card`);
    await ack(`弹框变了，没按 · ${where}\n现在的弹框已经有一张卡片了，请点那一张`);
    return { ok: false, stale: true, paneId: target.paneId };
  }
  console.log(`stale · ${where} · dialog changed, not sent; a new card for the one on screen`);
  // Said first, so on a chat where the ack is its own message it sits above
  // the card it points to.
  await ack(`弹框变了，没按 · ${where}\n已换成下面这张新卡片`);
  try {
    await sendDialogCard(target, screen, dialog, deps);
    return { ok: false, stale: true, replaced: true, paneId: target.paneId };
  } catch (error) {
    console.error(`replacement card failed · ${where}: ${describeError(error)}`);
    await channel.reply(`新卡片没发出去（${describeError(error)}），请回到电脑处理`).catch(() => {});
    return { ok: false, stale: true, paneId: target.paneId };
  }
}

function liveDialog(paneId, deps) {
  const screen = readPaneScreen(paneId, {}, deps.run ?? runHerdr);
  return screenHasLiveDialog(screen) ? dialogFingerprint(screen) : undefined;
}

// A multi-question form advances in place, tab by tab, and Herdr fires no event
// for the next question. The desktop panel follows a form itself, from inside
// the hook; a chat ping goes out as that hook exits, so answering the first
// question from the phone left every later one sitting in the terminal with
// nobody told. After a reply lands in a dialog, wait for the question that
// replaces it and ping that one too, on the channel the reply came from, under
// the same heading, with its own buttons and fingerprint. Returns whether a
// next question was pinged.
async function followForm(target, answered, deps) {
  const { channel } = deps;
  const run = deps.run ?? runHerdr;
  const where = target.where || target.paneId;
  const next = await nextDialog({
    read: () => readPaneScreen(target.paneId, {}, run),
    status: () => currentPaneStatus(target.paneId, run),
    answered,
    wait: deps.wait,
  });
  if (!next) {
    return false;
  }
  const title = target.title || statusTitle({}, {}, "blocked");
  const options = dialogChoices(next.screen);
  let body = sessionDialogBody(target.paneId, next.screen, { run });
  if (!body) {
    saveScreen("last-blocked-screen.txt", next.screen);
    body = blockedSnippet(next.screen);
  }
  const message = target.layout === "main" ? mainBlockedText(body) : composeMessage(title, where, "blocked", body);
  try {
    const messageId = await channel.ping(message, { options });
    rememberOutbound({
      messageId,
      paneId: target.paneId,
      status: "blocked",
      where: target.where,
      title,
      fingerprint: next.fingerprint,
      options,
      channel: channel.name,
      text: message,
      layout: target.layout,
    });
  } catch (error) {
    // The answer itself went through and was acked; only the next question's
    // ping was lost, and that is worth a line of its own.
    console.error(`follow-on ping failed · ${where}: ${describeError(error)}`);
    return false;
  }
  console.log(`follows on · ${where}`);
  return true;
}

export function pollEnabled() {
  return envFlag("TELEGRAM_POLL", true);
}
