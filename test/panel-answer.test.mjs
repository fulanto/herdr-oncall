import assert from "node:assert/strict";
import test from "node:test";
import { askedPing, blockedSnippet, dialogChoices, dialogFingerprint } from "../src/lib/index.mjs";
import { deliverReply } from "../src/inbound/reply.mjs";
import { panelChain, panelStep, panelTyped, printPanelStep } from "../src/inbound/panel-answer.mjs";
import { screenFixture } from "./helpers/screens.mjs";
import { pane, typed } from "./helpers/pane.mjs";

// What is typed into a desktop panel, or clicked in it, goes to the pane
// through deliverReply like a reply from the phone, and what comes back
// decides what the panel shows next. These cases walk that road without the
// panel binary: the panel is a list of what the user does in it, the pane a
// fake herdr showing a captured screen.

const WHERE = "repo · task · pane 1";
const pasted = (text) => `pane send-text w8:p1 \x1b[200~${text}\x1b[201~`;
const ENTER = "pane send-keys w8:p1 enter";
const WORDS = "先别动。yes 也不行，1 号方案换成 no-op。\n第二行：原因见上。";
// Nothing asked by message, and herdr reads the agent's state off its screen.
const PLAIN = { askedQuestion: () => undefined, detectionSkipped: () => false, wait: async () => {} };
const click = (index) => ({ kind: "button", index });
const words = (text) => ({ kind: "text", text });

// The view of the dialog on `screen`, as the hook's panel builds it.
function viewOf(screen) {
  return { body: blockedSnippet(screen), options: dialogChoices(screen), fingerprint: dialogFingerprint(screen) };
}

// A panel with the user's `actions` in it, one per showing (none left: the
// panel times out), over a pane in `state`. `follow` is what the hook passes
// to move on with a form.
async function inPanel(first, actions, state, { deps = {}, reopens = 11, follow } = {}) {
  const calls = [];
  const shown = [];
  const lines = [];
  const run = pane(calls, state);
  const outcome = await panelChain(first, {
    where: WHERE,
    reopens,
    show: async (view) => {
      shown.push(view);
      const action = actions[shown.length - 1];
      return action ? { outcome: "answered", typed: panelTyped(view.options, action) } : { outcome: "timeout" };
    },
    deliver: (text, view) => deliverReply("w8:p1", text, "blocked", { ...PLAIN, ...deps, fingerprint: view.fingerprint, call: view.call, asked: view.asked, run }),
    viewOf,
    follow,
    onStep: (step) => lines.push(...step.lines),
  });
  return { outcome, calls, shown, lines };
}

test("a panel's answer is the button's own key, its number, or the words as typed", () => {
  const options = [
    { key: "1", send: "y", label: "Yes" },
    { key: "2", label: "No" },
  ];
  assert.equal(panelTyped(options, click(0)), "y");
  assert.equal(panelTyped(options, click(1)), "2");
  assert.equal(panelTyped([], click(2)), "3", "a button the options do not know is its number");
  assert.equal(panelTyped(options, words("先别动")), "先别动");
});

test("a button in the panel presses its choice, and the panel is done", async () => {
  const screen = screenFixture("claude-bash-permission");
  const { outcome, calls, shown, lines } = await inPanel(viewOf(screen), [click(0)], { screen });
  assert.equal(outcome, "handled");
  assert.deepEqual(typed(calls), ["pane send-keys w8:p1 1"]);
  assert.equal(shown.length, 1);
  assert.deepEqual(lines, [`panel sent · ${WHERE}`]);
});

test("words typed in the panel on an approval refuse it, and nothing is followed after that", async () => {
  // Words cannot approve. On Claude Code's permission dialog they go in on
  // "No", as what to do instead; on Codex's approval after its refusing key.
  const claude = screenFixture("claude-bash-permission");
  let asked = 0;
  const follow = () => {
    asked++;
    return undefined;
  };
  const amended = await inPanel(viewOf(claude), [words(WORDS)], { screen: claude }, { follow });
  assert.equal(amended.outcome, "handled");
  assert.deepEqual(typed(amended.calls), ["pane send-keys w8:p1 down down down", "pane send-keys w8:p1 tab", pasted(WORDS), ENTER]);
  assert.deepEqual(amended.lines, [`panel declined · ${WHERE} · the words went in as what to do instead`]);
  assert.equal(amended.shown.length, 1);
  // What the agent prints about the refusal is not its next question.
  assert.equal(asked, 0, "a refused approval is not followed like a form");

  const codex = screenFixture("codex-approval");
  const state = {
    screen: codex,
    after: (args, now) => {
      if (args.join(" ") === "pane send-keys w8:p1 esc") {
        now.screen = screenFixture("codex-approval-declined");
        now.status = "idle";
      }
    },
  };
  const declined = await inPanel(viewOf(codex), [words(WORDS)], state, { follow });
  assert.deepEqual(typed(declined.calls), ["pane send-keys w8:p1 esc", `agent prompt w8:p1 ${WORDS}`]);
  assert.deepEqual(declined.lines, [`panel declined · ${WHERE} · the words went in as what to do instead`]);
  assert.equal(asked, 0);

  // The dialog that will not go away: refused, and the words did not follow.
  const stuck = await inPanel(viewOf(codex), [words(WORDS)], { screen: codex });
  assert.equal(stuck.outcome, "handled");
  assert.deepEqual(typed(stuck.calls), ["pane send-keys w8:p1 esc"]);
  assert.match(stuck.lines[0], /^panel declined · repo · task · pane 1 · the words did not go in: the pane is still waiting/);
});

test("words the dialog cannot take bring the same panel back, with why and with its buttons", async () => {
  // Its "No" is already a text field: no way in was measured on that state.
  const screen = screenFixture("claude-permission-amending");
  const first = viewOf(screen);
  const { outcome, calls, shown, lines } = await inPanel(first, [words(WORDS), click(0)], { screen });
  assert.equal(outcome, "handled");
  assert.equal(shown.length, 2);
  assert.equal(shown[1].note, "这个确认框不能用文字回答，请点按钮");
  assert.deepEqual(shown[1].options, first.options, "the buttons are still there to press");
  assert.equal(shown[1].body, first.body);
  assert.equal(shown[1].fingerprint, first.fingerprint);
  assert.deepEqual(typed(calls), ["pane send-keys w8:p1 1"], "the words were typed nowhere, the button was pressed");
  assert.deepEqual(lines, [
    `panel not sent · ${WHERE} · the dialog on screen takes its buttons, not typed words`,
    `panel follows on · ${WHERE} · the same dialog, its answer was not typed`,
    `panel sent · ${WHERE}`,
  ]);
});

test("a panel that keeps being refused stops coming back, and says it was not typed", async () => {
  const screen = screenFixture("claude-permission-amending");
  const again = [words("一"), words("二"), words("三"), words("四")];
  const { outcome, calls, shown, lines } = await inPanel(viewOf(screen), again, { screen }, { reopens: 2 });
  assert.equal(outcome, "refused", "the caller goes on to the phone");
  assert.equal(shown.length, 3, "shown, and back twice");
  assert.deepEqual(typed(calls), []);
  assert.equal(lines.at(-1), `panel not sent · ${WHERE} · the dialog on screen takes its buttons, not typed words`);
  assert.equal(lines.filter((line) => line.includes("follows on")).length, 2);
});

const ASKED_CALL = { agent: "codex", file: "/sessions/rollout-1.jsonl", id: "call_1", name: "request_user_input_async", asks: true, sidechain: false, waits: "message" };
const STACK = [
  { title: "用哪种语言？", options: ["Rust", "Go"] },
  { title: "用哪个数据库？", options: ["Postgres", "SQLite"] },
];
// The view of a question asked by message, as the hook's panel builds it.
const askedView = (questions, item = 0, answers = []) => ({ ...askedPing(questions, item), fingerprint: undefined, call: ASKED_CALL, asked: { item, answers, questions } });

test("a call that asks two questions by message: the panel shows them in turn and types once", async () => {
  const state = { screen: screenFixture("codex-async-two-collapsed"), ansi: screenFixture("codex-async-two-collapsed", "ansi") };
  const deps = { callState: () => "open", askedQuestion: () => ({ call: ASKED_CALL, questions: STACK }) };
  const { outcome, calls, shown, lines } = await inPanel(askedView(STACK), [click(0), words("都不用，换 MySQL 8")], state, { deps });
  assert.equal(outcome, "handled");
  assert.equal(shown.length, 2);
  assert.equal(shown[1].body, "用哪个数据库？\n\n1. Postgres\n2. SQLite");
  assert.deepEqual(shown[1].options.map((option) => option.label), ["Postgres", "SQLite"]);
  assert.deepEqual(shown[1].asked, { item: 1, answers: ["Rust"], questions: STACK });
  assert.equal(shown[1].call, ASKED_CALL);
  // One message answers the call, after the last question has its answer.
  assert.deepEqual(typed(calls), [pasted("用哪种语言？ → Rust\n用哪个数据库？ → 都不用，换 MySQL 8"), ENTER]);
  assert.deepEqual(lines, [
    `panel noted · ${WHERE} · question 1 of 2 has its answer`,
    `panel follows on · ${WHERE} · question 2 of 2`,
    `panel sent · ${WHERE}`,
  ]);
});

test("the next question does not carry the note of a refusal before it", () => {
  const view = { ...askedView(STACK), note: "终端输入框里有没发出的内容" };
  const step = panelStep(view, { status: 0, stdout: "", more: { item: 1, answers: ["Go"], questions: STACK } }, { where: WHERE });
  assert.equal(step.outcome, "more");
  assert.equal("note" in step.next, false);
  assert.deepEqual(step.more, { item: 1, answers: ["Go"], questions: STACK });
});

test("a click that did not land shows the dialog that is up now, and one that found none ends the panel", async () => {
  // The panel was showing the permission dialog; the pane has moved on to a
  // question. Nothing is pressed: a "1" meant for one must not land on the other.
  const old = viewOf(screenFixture("claude-bash-permission"));
  const now = screenFixture("claude-ask-single");
  const moved = await inPanel(old, [click(0), click(1)], { screen: now });
  assert.equal(moved.shown.length, 2);
  assert.equal(moved.shown[1].fingerprint, dialogFingerprint(now.trimEnd()));
  assert.deepEqual(moved.shown[1].options.map((option) => option.label), dialogChoices(now).map((option) => option.label));
  assert.deepEqual(typed(moved.calls), ["pane send-keys w8:p1 2"], "the first click pressed nothing, the second pressed the new dialog");
  assert.deepEqual(moved.lines, [
    `panel not sent · ${WHERE} · the dialog changed`,
    `panel follows on · ${WHERE} · showing the dialog that is up now`,
    `panel sent · ${WHERE}`,
  ]);

  // The same click with no room left ends it instead of reopening for ever.
  const capped = await inPanel(old, [click(0)], { screen: now }, { reopens: 0 });
  assert.equal(capped.outcome, "resolved");
  assert.equal(capped.shown.length, 1);
  assert.deepEqual(capped.lines, [`panel not sent · ${WHERE} · the dialog changed`, `panel closed · ${WHERE} · nothing left to answer`]);

  // Answered elsewhere: no dialog left on the pane.
  const gone = await inPanel(old, [click(0)], { screen: screenFixture("codex-approval-declined"), status: "idle" });
  assert.equal(gone.outcome, "resolved");
  assert.deepEqual(typed(gone.calls), []);
  assert.deepEqual(gone.lines, [`panel not sent · ${WHERE} · the dialog was already answered`, `panel closed · ${WHERE} · nothing left to answer`]);
});

test("an answer that went in is followed by the form's next question, when the caller follows forms", async () => {
  const first = screenFixture("claude-ask-form-q1");
  const second = screenFixture("claude-ask-single");
  const followed = [];
  const follow = (view, step, room) => {
    followed.push({ fingerprint: view.fingerprint, outcome: step.outcome, room });
    return followed.length === 1 ? viewOf(second) : undefined;
  };
  const state = {
    screen: first,
    after: (args, now) => {
      if (args.join(" ") === "pane send-keys w8:p1 1") {
        now.screen = second;
      }
    },
  };
  const { outcome, shown, calls } = await inPanel(viewOf(first), [click(0), click(2)], state, { follow });
  assert.equal(outcome, "handled");
  assert.equal(shown.length, 2);
  assert.deepEqual(typed(calls), ["pane send-keys w8:p1 1", "pane send-keys w8:p1 3"]);
  assert.deepEqual(followed, [
    { fingerprint: dialogFingerprint(first), outcome: "sent", room: true },
    { fingerprint: dialogFingerprint(second), outcome: "sent", room: true },
  ]);
});

test("a panel that ends without an answer ends the chain with how it ended", async () => {
  const screen = screenFixture("claude-bash-permission");
  const { outcome, calls, lines } = await inPanel(viewOf(screen), [], { screen });
  assert.equal(outcome, "timeout");
  assert.deepEqual(typed(calls), []);
  assert.deepEqual(lines, []);
});

test("keys herdr would not take are an error line, and the panel is done", async () => {
  const screen = screenFixture("claude-bash-permission");
  const state = { screen, fail: (args) => (args[1] === "send-keys" ? { status: 1, stdout: "", stderr: "pane is gone" } : undefined) };
  const { outcome, lines } = await inPanel(viewOf(screen), [click(0)], state);
  assert.equal(outcome, "handled");
  assert.deepEqual(lines, [`panel delivery failed · ${WHERE}: pane is gone`]);

  const out = [];
  const err = [];
  const sinks = { log: (line) => out.push(line), error: (line) => err.push(line) };
  printPanelStep(panelStep({}, { status: 1, stderr: "pane is gone" }, { where: WHERE }), sinks);
  printPanelStep(panelStep({}, { status: 0, stdout: "" }, { where: WHERE }), sinks);
  assert.deepEqual(err, [`panel delivery failed · ${WHERE}: pane is gone`]);
  assert.deepEqual(out, [`panel sent · ${WHERE}`]);
});

test("each way an answer is refused tells the panel's user why, in the chat's words", () => {
  const view = { body: "Do you want to proceed?", options: [{ key: "1", label: "Yes" }] };
  const noted = (result) => panelStep(view, { status: 1, ...result }, { where: WHERE }).next.note;
  assert.equal(noted({ refused: "dialog" }), "这个确认框不能用文字回答，请点按钮");
  assert.match(noted({ refused: "draft", draft: "半句话" }), /终端输入框里有没发出的内容「半句话」/);
  assert.match(noted({ refused: "unfolded" }), /这个提问在终端上展开着/);
  assert.match(noted({ refused: "other-dialog" }), /屏幕上现在是另一个确认框/);
  assert.match(noted({ refused: "no-dialog" }), /屏幕上没认出确认框/);
});

test("the escalation's panel says the same things under its own name", () => {
  const label = "worker · api-e2e · repo · api-e2e";
  const step = (result, room = true) => panelStep({ body: "b", options: [] }, result, { name: "escalation panel", where: label, room });
  assert.deepEqual(step({ status: 0, stdout: "" }).lines, [`escalation panel sent · ${label}`]);
  assert.deepEqual(step({ status: 0, stdout: "", declined: true }).lines, [`escalation panel declined · ${label} · the words went in as what to do instead`]);
  assert.deepEqual(step({ status: 1, stderr: "boom", declined: true }).lines, [`escalation panel declined · ${label} · the words did not go in: boom`]);
  assert.deepEqual(step({ status: 1, stale: true, reason: "gone" }).lines, [
    `escalation panel not sent · ${label} · the dialog was already answered`,
    `escalation panel closed · ${label} · nothing left to answer`,
  ]);
  assert.equal(step({ status: 1, refused: "dialog" }, false).next, undefined, "no room: the refusal is not shown again");
});
