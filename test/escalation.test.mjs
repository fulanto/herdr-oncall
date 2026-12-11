import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dialogFingerprint, roleSettings, screenHasLiveDialog } from "../src/lib/index.mjs";
import { armEscalation, checkEscalations, escalationPanel, readEscalations } from "../src/inbound/escalation.mjs";
import { screenFixture } from "./helpers/screens.mjs";

const DROVER = roleSettings({
  MAIN_AGENT_NAME: "drover",
  SUPERVISOR_ESCALATE_SEC: "300",
  SUPERVISOR_ESCALATE_SEC_CODEX: "120",
  SUPERVISED_ESCALATE_SEC: "600",
});

const DIALOG = [
  "⏺ Bash(podman machine list)",
  "",
  "  Do you want to proceed?",
  "  ❯ 1. Yes",
  "    2. Yes, and don't ask again for podman commands",
  "    3. No",
  "",
  "  Esc to cancel · Tab to amend",
].join("\n");

// The next dialog of the same pane: another command, so another fingerprint.
const NEXT_DIALOG = DIALOG.replace("podman machine list", "podman machine start");

// The dialog answered: the turn goes on, nothing waiting below it.
const ANSWERED = ["⏺ Bash(podman machine list)", "  ⎿  NAME  VM TYPE", "", "⏺ The machine is up.", "", "────────", "❯ ", "────────"].join(
  "\n",
);

const MINUTE = 60_000;

function withState(body) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "oncall-escalation-"));
    const previous = process.env.HERDR_PLUGIN_STATE_DIR;
    process.env.HERDR_PLUGIN_STATE_DIR = dir;
    try {
      await body(dir);
    } finally {
      if (previous === undefined) {
        delete process.env.HERDR_PLUGIN_STATE_DIR;
      } else {
        process.env.HERDR_PLUGIN_STATE_DIR = previous;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

// The poller's view of the world, all of it fake: what each pane shows, which
// panes exist, which of them an agent has left, what was pinged and what was
// logged. `pane get` answers as herdr 0.9.5 does: a pane an agent occupies
// names it in `agent`, and one whose agent exited or was released is back to
// its shell, with no `agent` and an `unknown` status.
function world({ screens, closed = [], agentless = [], mainKind = "claude", status = "blocked" }) {
  const pinged = [];
  const panels = [];
  const lines = [];
  const noAgent = typeof agentless === "function" ? agentless : (paneId) => agentless.includes(paneId);
  const run = (args) => {
    if (args[0] === "pane" && args[1] === "get") {
      if (closed.includes(args[2])) {
        return { status: 1, stdout: "", stderr: '{"error":{"code":"pane_not_found","message":"pane not found"}}' };
      }
      const pane = noAgent(args[2])
        ? { agent_status: "unknown", pane_id: args[2] }
        : { agent: "claude", agent_status: typeof status === "function" ? status() : status, pane_id: args[2] };
      return { status: 0, stdout: JSON.stringify({ id: "cli:pane:get", result: { pane, type: "pane_info" } }) };
    }
    if (args[0] === "agent" && args[1] === "list") {
      return {
        status: 0,
        stdout: JSON.stringify({ result: { agents: [{ name: "drover", agent: mainKind, pane_id: "w1:p1", agent_status: "idle" }] } }),
      };
    }
    return { status: 0, stdout: "" };
  };
  const pass = (now, extra = {}) =>
    checkEscalations({
      now,
      run,
      readScreen: (paneId) => screens[paneId] ?? "",
      settings: DROVER,
      enabled: true,
      channels: ["feishu"],
      panelReady: false,
      ping: async (call) => pinged.push(call),
      panel: (call) => panels.push(call),
      body: () => "podman machine list",
      wait: async () => {},
      log: (line) => lines.push(line),
      ...extra,
    });
  return { pinged, panels, lines, pass };
}

function arm(paneId, role, name, screen, now) {
  return armEscalation(
    { paneId, role, name, kind: "claude", where: `repo · ${name}`, fingerprint: dialogFingerprint(screen), thresholdSec: 600 },
    now,
  );
}

test(
  "the same dialog waiting past the threshold is pinged once, and only once",
  withState(async () => {
    const t0 = 1_000_000;
    arm("w7M:p1", "worker", "api-e2e", DIALOG, t0);
    const w = world({ screens: { "w7M:p1": DIALOG } });

    assert.deepEqual(await w.pass(t0 + 9 * MINUTE), [{ paneId: "w7M:p1", outcome: "waiting" }]);
    assert.equal(w.pinged.length, 0);

    assert.deepEqual(await w.pass(t0 + 10 * MINUTE), [{ paneId: "w7M:p1", outcome: "pinged" }]);
    assert.equal(w.pinged.length, 1);
    const [ping] = w.pinged;
    assert.match(ping.text, /^升级 · worker api-e2e 卡在确认框 10 分钟\nrepo · api-e2e\n这类弹框平时由编排者批/);
    // Its buttons and fingerprint go out with it, as any blocked ping's do.
    assert.deepEqual(
      ping.options.map((option) => option.send),
      ["1", "2", "3"],
    );
    assert.equal(ping.fingerprint, dialogFingerprint(DIALOG));
    assert.ok(w.lines.includes("escalated · worker · api-e2e · repo · api-e2e · after 10 分钟"));

    assert.deepEqual(await w.pass(t0 + 11 * MINUTE), [{ paneId: "w7M:p1", outcome: "already" }]);
    assert.deepEqual(await w.pass(t0 + 60 * MINUTE), [{ paneId: "w7M:p1", outcome: "already" }]);
    assert.equal(w.pinged.length, 1);
  }),
);

test(
  "a Herdr event for the same dialog keeps its clock, a different dialog starts over",
  withState(async () => {
    const t0 = 2_000_000;
    assert.equal(arm("w7M:p1", "worker", "api-e2e", DIALOG, t0).kept, false);
    const again = arm("w7M:p1", "worker", "api-e2e", DIALOG, t0 + 4 * MINUTE);
    assert.equal(again.kept, true);
    assert.equal(again.record.startedAt, t0);

    // The poller sees the next dialog before any hook does: counted from now.
    const w = world({ screens: { "w7M:p1": NEXT_DIALOG } });
    assert.deepEqual(await w.pass(t0 + 9 * MINUTE), [{ paneId: "w7M:p1", outcome: "reset" }]);
    assert.equal(readEscalations()["w7M:p1"].startedAt, t0 + 9 * MINUTE);
    assert.equal(readEscalations()["w7M:p1"].fingerprint, dialogFingerprint(NEXT_DIALOG));
    assert.deepEqual(await w.pass(t0 + 12 * MINUTE), [{ paneId: "w7M:p1", outcome: "waiting" }]);
    assert.deepEqual(await w.pass(t0 + 19 * MINUTE), [{ paneId: "w7M:p1", outcome: "pinged" }]);

    // A hook arming a different dialog resets an escalated record too.
    const fresh = arm("w7M:p1", "worker", "api-e2e", DIALOG, t0 + 20 * MINUTE);
    assert.equal(fresh.kept, false);
    assert.equal(fresh.record.escalatedAt, undefined);
  }),
);

test(
  "a dialog that left the screen is forgotten, a blank read is not evidence",
  withState(async () => {
    const t0 = 3_000_000;
    arm("w7M:p1", "worker", "api-e2e", DIALOG, t0);
    arm("w7N:p1", "worker", "api-sbx", DIALOG, t0);
    arm("w7P:p1", "worker", "api-aux", DIALOG, t0);
    const w = world({ screens: { "w7M:p1": ANSWERED, "w7N:p1": "   " }, closed: ["w7P:p1"] });

    const outcomes = await w.pass(t0 + MINUTE);
    assert.deepEqual(outcomes, [
      { paneId: "w7M:p1", outcome: "cleared" },
      { paneId: "w7N:p1", outcome: "unreadable" },
      { paneId: "w7P:p1", outcome: "cleared" },
    ]);
    assert.deepEqual(Object.keys(readEscalations()), ["w7N:p1"]);
    assert.ok(w.lines.includes("escalation cleared · worker · api-e2e · repo · api-e2e · dialog gone"));
    assert.ok(w.lines.includes("escalation cleared · worker · api-aux · repo · api-aux · pane closed"));
  }),
);

test(
  "one read without the dialog is read again before the record goes",
  withState(async () => {
    const t0 = 4_000_000;
    arm("w7M:p1", "worker", "api-e2e", DIALOG, t0);
    let reads = 0;
    const w = world({ screens: {} });
    // Mid-redraw on the first read, the dialog back on the second.
    const outcome = await w.pass(t0 + MINUTE, { readScreen: () => (reads++ === 0 ? ANSWERED : DIALOG) });
    assert.deepEqual(outcome, [{ paneId: "w7M:p1", outcome: "waiting" }]);
    assert.equal(readEscalations()["w7M:p1"].startedAt, t0);
  }),
);

test(
  "an orchestrator waits 5 minutes under Claude Code and 2 under Codex",
  withState(async () => {
    const t0 = 5_000_000;
    arm("w75:p7", "supervisor", "orch-oncall", DIALOG, t0);
    const claudeMain = world({ screens: { "w75:p7": DIALOG }, mainKind: "claude" });
    assert.deepEqual(await claudeMain.pass(t0 + 3 * MINUTE), [{ paneId: "w75:p7", outcome: "waiting" }]);

    const codexMain = world({ screens: { "w75:p7": DIALOG }, mainKind: "codex" });
    assert.deepEqual(await codexMain.pass(t0 + 3 * MINUTE), [{ paneId: "w75:p7", outcome: "pinged" }]);
    assert.match(codexMain.pinged[0].text, /^升级 · 编排者 orch-oncall 卡在确认框 3 分钟\n.*\n这类弹框平时由主会话批/);
  }),
);

test(
  "no phone paired: the desktop panel; neither: a line saying so; switched off: held",
  withState(async () => {
    const t0 = 6_000_000;
    arm("w7M:p1", "worker", "api-e2e", DIALOG, t0);
    const panelOnly = world({ screens: { "w7M:p1": DIALOG } });
    assert.deepEqual(await panelOnly.pass(t0 + 10 * MINUTE, { channels: [], panelReady: true }), [
      { paneId: "w7M:p1", outcome: "panel" },
    ]);
    assert.equal(panelOnly.panels.length, 1);
    assert.equal(panelOnly.pinged.length, 0);

    arm("w7N:p1", "worker", "api-sbx", DIALOG, t0);
    const nothing = world({ screens: { "w7M:p1": DIALOG, "w7N:p1": DIALOG } });
    const outcomes = await nothing.pass(t0 + 10 * MINUTE, { channels: [], panelReady: false });
    assert.deepEqual(outcomes.at(-1), { paneId: "w7N:p1", outcome: "unsent" });

    arm("w7P:p1", "worker", "api-aux", DIALOG, t0);
    const off = world({ screens: { "w7M:p1": DIALOG, "w7N:p1": DIALOG, "w7P:p1": DIALOG } });
    assert.deepEqual((await off.pass(t0 + 10 * MINUTE, { enabled: false })).at(-1), { paneId: "w7P:p1", outcome: "held" });
    assert.equal(off.pinged.length, 0);
    // Turned back on, the dialog that is still waiting goes out.
    assert.deepEqual((await off.pass(t0 + 11 * MINUTE)).at(-1), { paneId: "w7P:p1", outcome: "pinged" });
  }),
);

// Seen live: a worker reading a session record printed an approval's text, and
// with only its spinner and the prompt box below, the screen read as a live
// dialog. The poller reset the worker's clock twice ("a different dialog is
// up") while Herdr said, rightly, that the worker was working.
const QUOTED = [
  "⏺ 会话记录里有一个确认框：",
  "",
  "  Do you want to proceed?",
  "  ❯ 1. Yes",
  "    2. No",
  "",
  "✶ Reading… (12s · esc to interrupt)",
  "",
  "────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────",
  "  ⏵⏵ auto mode on (shift+tab to cycle)",
].join("\n");

test(
  "dialog text the agent printed itself is not a dialog while Herdr says it is working",
  withState(async () => {
    // The premise: the screen alone cannot tell.
    assert.equal(screenHasLiveDialog(QUOTED), true);
    const t0 = 7_000_000;
    arm("w7T:p1", "worker", "ho-roles", DIALOG, t0);
    arm("w7W:p1", "worker", "dr-oncall", QUOTED, t0);
    const working = world({ screens: { "w7T:p1": QUOTED, "w7W:p1": QUOTED }, status: "working" });
    // Neither reset nor counted: the approved dialog's record is cleared, and
    // so is one armed on that very screen, ten minutes on or not.
    assert.deepEqual(await working.pass(t0 + 11 * MINUTE), [
      { paneId: "w7T:p1", outcome: "cleared" },
      { paneId: "w7W:p1", outcome: "cleared" },
    ]);
    assert.equal(working.pinged.length, 0);
    assert.deepEqual(readEscalations(), {});
    assert.ok(!working.lines.some((line) => line.startsWith("escalation reset")));
  }),
);

test(
  "the same screen with Herdr saying blocked, done or nothing still counts as the dialog",
  withState(async () => {
    const t0 = 8_000_000;
    arm("w7W:p1", "worker", "dr-oncall", QUOTED, t0);
    assert.deepEqual(await world({ screens: { "w7W:p1": QUOTED }, status: "blocked" }).pass(t0 + 5 * MINUTE), [
      { paneId: "w7W:p1", outcome: "waiting" },
    ]);
    // done / idle with a dialog drawn is Herdr missing it.
    assert.deepEqual(await world({ screens: { "w7W:p1": QUOTED }, status: "done" }).pass(t0 + 6 * MINUTE), [
      { paneId: "w7W:p1", outcome: "waiting" },
    ]);
    const unknown = world({ screens: { "w7W:p1": QUOTED }, status: undefined });
    assert.deepEqual(await unknown.pass(t0 + 10 * MINUTE), [{ paneId: "w7W:p1", outcome: "pinged" }]);
    assert.equal(readEscalations()["w7W:p1"].startedAt, t0);
  }),
);

// ---------------------------------------------------------------------------
// A worker's question asked by message (Codex's request_user_input_async)
// draws no dialog: the screen is a capture of it folded up, and what is asked
// comes from the session.

const ASKED_CALL = { agent: "codex", file: "/nowhere.jsonl", id: "call_q1", name: "request_user_input_async", asks: true, sidechain: false, waits: "message" };
const QUESTION = { call: ASKED_CALL, questions: [{ title: "周末去哪？", options: ["爬山", "看海"], text: "周末去哪？\n\n1. 爬山\n2. 看海" }] };

function armAsked(now, call = ASKED_CALL) {
  return armEscalation({ paneId: "w7Q:p1", role: "worker", name: "cx-ask", kind: "codex", where: "repo · cx-ask", fingerprint: undefined, call, thresholdSec: 600 }, now);
}

test(
  "a worker's question asked by message escalates with its title and choices, and a reply knows which question it answers",
  withState(async () => {
    const t0 = 9_000_000;
    armAsked(t0);
    // The same question reported again keeps its clock; another one starts over.
    assert.equal(armAsked(t0 + MINUTE).kept, true);
    assert.equal(armAsked(t0 + MINUTE, { ...ASKED_CALL, id: "call_q0" }).kept, false);
    armAsked(t0);
    const w = world({ screens: { "w7Q:p1": screenFixture("codex-async-collapsed") } });
    const asked = () => QUESTION;
    assert.deepEqual(await w.pass(t0 + 9 * MINUTE, { asked }), [{ paneId: "w7Q:p1", outcome: "waiting" }]);
    assert.deepEqual(await w.pass(t0 + 10 * MINUTE, { asked }), [{ paneId: "w7Q:p1", outcome: "pinged" }]);
    const [ping] = w.pinged;
    assert.match(ping.text, /^升级 · worker cx-ask 卡在确认框 10 分钟\nrepo · cx-ask\n[^\n]*\n\n周末去哪？\n\n1\. 爬山\n2\. 看海/);
    assert.deepEqual(ping.options, [
      { key: "1", send: "1", label: "爬山" },
      { key: "2", send: "2", label: "看海" },
    ]);
    assert.equal(ping.fingerprint, undefined);
    assert.equal(ping.call.id, "call_q1");
    assert.deepEqual(ping.asked, { item: 0, answers: [], questions: [{ title: "周末去哪？", options: ["爬山", "看海"] }] });
    assert.deepEqual(await w.pass(t0 + 11 * MINUTE, { asked }), [{ paneId: "w7Q:p1", outcome: "already" }]);
  }),
);

test(
  "a question that got its answer is cleared, and the next one asked starts its own clock",
  withState(async () => {
    const t0 = 9_500_000;
    armAsked(t0);
    const w = world({ screens: { "w7Q:p1": screenFixture("codex-async-collapsed") } });
    // Another call is what the session has open now.
    const next = { ...QUESTION, call: { ...ASKED_CALL, id: "call_q2" } };
    assert.deepEqual(await w.pass(t0 + 11 * MINUTE, { asked: () => next }), [{ paneId: "w7Q:p1", outcome: "reset" }]);
    assert.equal(readEscalations()["w7Q:p1"].call.id, "call_q2");
    assert.equal(readEscalations()["w7Q:p1"].startedAt, t0 + 11 * MINUTE);
    // Nothing is asked any more, though herdr has not caught up yet.
    assert.deepEqual(await w.pass(t0 + 12 * MINUTE, { asked: () => undefined }), [{ paneId: "w7Q:p1", outcome: "cleared" }]);
    assert.ok(w.lines.includes("escalation cleared · worker · cx-ask · repo · cx-ask · question answered"));
    assert.equal(w.pinged.length, 0);
  }),
);

// A turn that asks and ends at once: herdr says done, Codex has taken the
// question off the screen, and nobody has answered it.
test(
  "a question asked by message outlives its turn: it stays armed and comes due, until a message answers it",
  withState(async () => {
    const t0 = 9_700_000;
    const ended = ["• 问题已经发出，等你回复。", "", "› ", "", "  gpt-5.1 high · ~/repo"].join("\n");
    armAsked(t0);
    const w = world({ screens: { "w7Q:p1": ended }, status: "done" });
    const asked = () => QUESTION;
    assert.deepEqual(await w.pass(t0 + 9 * MINUTE, { asked }), [{ paneId: "w7Q:p1", outcome: "waiting" }]);
    assert.equal(readEscalations()["w7Q:p1"].startedAt, t0, "the clock did not start over");
    assert.deepEqual(await w.pass(t0 + 10 * MINUTE, { asked }), [{ paneId: "w7Q:p1", outcome: "pinged" }]);
    assert.match(w.pinged[0].text, /周末去哪？\n\n1\. 爬山\n2\. 看海/);
    assert.equal(w.pinged[0].call.id, "call_q1");
    // Its answer arrived as the message that started the next turn.
    assert.deepEqual(await w.pass(t0 + 11 * MINUTE, { asked: () => undefined }), [{ paneId: "w7Q:p1", outcome: "cleared" }]);
    assert.ok(w.lines.includes("escalation cleared · worker · cx-ask · repo · cx-ask · question answered"));
  }),
);

// ---------------------------------------------------------------------------
// The agent has left the pane: it exited, or drover released it, and the pane
// is back to its shell. Nothing can be waiting there any more, whatever the
// screen seems to show. Seen live: a released worker's shell still showed the
// command line that had started it (`--permission-mode …`), the screen reading
// took that for a dialog, the record's clock started over on it as "a
// different dialog", and the shell was escalated ten minutes later, and again
// each time the screen changed.

const SHELL = screenFixture("shell-after-agent-exit");

test(
  "an agent that left its pane takes its escalation with it, though its shell reads like a dialog",
  withState(async () => {
    // The premise: the screen alone cannot tell.
    assert.equal(screenHasLiveDialog(SHELL), true);
    const t0 = 10_000_000;
    // Armed on the shell's own fingerprint, as the record was once its clock
    // had started over on it.
    arm("w7R:p2", "worker", "api-docs", SHELL, t0);
    // A question asked by message, which the session still calls open: with
    // no agent left there is nobody to answer it either.
    armAsked(t0);
    const w = world({ screens: { "w7R:p2": SHELL, "w7Q:p1": "➜  repo git:(main) ✗" }, agentless: ["w7R:p2", "w7Q:p1"] });
    const outcomes = await w.pass(t0 + 11 * MINUTE, { panelReady: true, asked: () => QUESTION });
    assert.deepEqual(outcomes, [
      { paneId: "w7R:p2", outcome: "cleared" },
      { paneId: "w7Q:p1", outcome: "cleared" },
    ]);
    assert.ok(w.lines.includes("escalation cleared · worker · api-docs · repo · api-docs · agent gone"));
    assert.ok(w.lines.includes("escalation cleared · worker · cx-ask · repo · cx-ask · agent gone"));
    assert.equal(w.pinged.length, 0);
    assert.equal(w.panels.length, 0);
    assert.deepEqual(readEscalations(), {});
  }),
);

test(
  "an escalation already sent is cleared, not counted afresh, once its agent has left and the screen changed",
  withState(async () => {
    const t0 = 10_500_000;
    arm("w7R:p2", "worker", "api-docs", DIALOG, t0);
    const screens = { "w7R:p2": DIALOG };
    const gone = [];
    const w = world({ screens, agentless: gone });
    assert.deepEqual(await w.pass(t0 + 10 * MINUTE), [{ paneId: "w7R:p2", outcome: "pinged" }]);
    assert.ok(readEscalations()["w7R:p2"].escalatedAt);
    // Answered by the orchestrator after all; the worker finished and was released.
    screens["w7R:p2"] = SHELL;
    gone.push("w7R:p2");
    assert.deepEqual(await w.pass(t0 + 11 * MINUTE), [{ paneId: "w7R:p2", outcome: "cleared" }]);
    assert.ok(w.lines.includes("escalation cleared · worker · api-docs · repo · api-docs · agent gone"));
    assert.ok(!w.lines.some((line) => line.startsWith("escalation reset")));
    assert.deepEqual(readEscalations(), {});
    // Nothing comes due later, however long the shell stays.
    assert.deepEqual(await w.pass(t0 + 22 * MINUTE), []);
    assert.equal(w.pinged.length, 1);
  }),
);

test(
  "one pane get without an agent is asked again, and one that fails is no evidence at all",
  withState(async () => {
    const t0 = 10_700_000;
    arm("w7R:p2", "worker", "api-docs", DIALOG, t0);
    // No agent named on the first read only: believed no more than one read
    // without the dialog is.
    let gets = 0;
    const once = world({ screens: { "w7R:p2": DIALOG }, agentless: () => gets++ === 0 });
    assert.deepEqual(await once.pass(t0 + MINUTE), [{ paneId: "w7R:p2", outcome: "waiting" }]);
    assert.equal(readEscalations()["w7R:p2"].startedAt, t0);
    // herdr answered with an error: the screen decides, as it always did.
    const failing = world({ screens: { "w7R:p2": DIALOG } });
    const run = (args) =>
      args[0] === "pane" && args[1] === "get"
        ? { status: 1, stdout: "", stderr: '{"error":{"code":"request_failed","message":"timed out"}}' }
        : { status: 0, stdout: "" };
    assert.deepEqual(await failing.pass(t0 + 10 * MINUTE, { run }), [{ paneId: "w7R:p2", outcome: "pinged" }]);
  }),
);

// Whether herdr before 0.9.5 named the agent in `pane get` was not checked. A
// pane described with no `agent` but with a status only an agent has is one an
// agent is in: were it read as agentless, such a herdr would have every
// escalation dropped, silently.
test(
  "a pane get with no agent named but a lifecycle status keeps its escalation, and it comes due",
  withState(async () => {
    const t0 = 10_800_000;
    arm("w7R:p2", "worker", "api-docs", DIALOG, t0);
    const w = world({ screens: { "w7R:p2": DIALOG } });
    const run = (args) =>
      args[0] === "pane" && args[1] === "get"
        ? { status: 0, stdout: JSON.stringify({ result: { pane: { agent_status: "blocked", pane_id: args[2] }, type: "pane_info" } }) }
        : { status: 0, stdout: "" };
    assert.deepEqual(await w.pass(t0 + 5 * MINUTE, { run }), [{ paneId: "w7R:p2", outcome: "waiting" }]);
    assert.deepEqual(await w.pass(t0 + 10 * MINUTE, { run }), [{ paneId: "w7R:p2", outcome: "pinged" }]);
    assert.equal(w.pinged.length, 1);
    assert.ok(!w.lines.some((line) => line.includes("agent gone")));
  }),
);

// ---------------------------------------------------------------------------
// The escalation's desktop panel (no phone paired), with nobody at it: `clicks`
// is what each showing of the panel hands back, `delivered` what deliverReply
// makes of each answer. Returns what was shown, what was delivered, the log.

async function panelWith(shown, clicks, delivered, extra = {}) {
  const opened = [];
  const sent = [];
  const lines = [];
  const outcome = await escalationPanel(shown, {
    show: async (args) => {
      opened.push(args);
      return clicks[opened.length - 1] ?? { kind: "timeout" };
    },
    deliver: async (paneId, text, status, options) => {
      sent.push({ paneId, text, status, options });
      return delivered[sent.length - 1];
    },
    log: (line) => lines.push(line),
    error: (line) => lines.push(`error: ${line}`),
    ...extra,
  });
  return { outcome, opened, sent, lines };
}

// What a pass hands the panel for a worker's dialog that is due.
async function duePanel(screen, t0, extra = {}) {
  arm("w7M:p1", "worker", "api-e2e", screen, t0);
  const w = world({ screens: { "w7M:p1": screen } });
  assert.deepEqual(await w.pass(t0 + 10 * MINUTE, { channels: [], panelReady: true, ...extra }), [{ paneId: "w7M:p1", outcome: "panel" }]);
  return w.panels[0];
}

const LABEL = "worker · api-e2e · repo · api-e2e";
const OK = { status: 0, stdout: "" };

test(
  "the escalation's panel: a button presses its choice with the dialog's fingerprint to check it against",
  withState(async () => {
    const shown = await duePanel(DIALOG, 11_000_000);
    const { opened, sent, lines } = await panelWith(shown, [{ kind: "button", index: 2 }], [OK]);
    assert.equal(opened.length, 1);
    assert.match(opened[0].title, /^升级 · worker api-e2e 卡在确认框 10 分钟$/);
    assert.equal(opened[0].where, "repo · api-e2e");
    assert.match(opened[0].body, /^这类弹框平时由[^\n]+\n\npodman machine list\n\n/);
    assert.equal(opened[0].kind, "blocked");
    assert.equal(opened[0].focus, "click");
    assert.deepEqual(sent, [{ paneId: "w7M:p1", text: "3", status: "blocked", options: { fingerprint: dialogFingerprint(DIALOG), call: undefined, asked: undefined, run: shown.run } }]);
    assert.deepEqual(lines, [`escalation panel sent · ${LABEL}`]);
  }),
);

test(
  "the escalation's panel: words the dialog cannot take bring it back with the reason and its buttons",
  withState(async () => {
    const shown = await duePanel(DIALOG, 11_100_000);
    const refused = { status: 1, refused: "dialog", stderr: "this dialog takes its buttons, not typed words" };
    const { opened, sent, lines } = await panelWith(shown, [{ kind: "text", text: "先别动" }, { kind: "button", index: 0 }], [refused, OK]);
    assert.equal(opened.length, 2);
    assert.equal(opened[1].body, `${opened[0].body}\n\n这个确认框不能用文字回答，请点按钮`);
    assert.deepEqual(opened[1].options, opened[0].options);
    assert.equal(opened[1].title, opened[0].title);
    assert.deepEqual(sent.map((item) => item.text), ["先别动", "1"]);
    assert.equal(sent[1].options.fingerprint, dialogFingerprint(DIALOG));
    assert.deepEqual(lines, [
      `escalation panel not sent · ${LABEL} · the dialog on screen takes its buttons, not typed words`,
      `escalation panel follows on · ${LABEL} · the same dialog, its answer was not typed`,
      `escalation panel sent · ${LABEL}`,
    ]);

    // Refused again and again, it says why once each time and stops coming back.
    const stubborn = await panelWith(shown, Array(9).fill({ kind: "text", text: "先别动" }), Array(9).fill(refused));
    assert.equal(stubborn.opened.length, 6, "shown, and back five times");
    assert.equal(stubborn.opened[5].body, opened[1].body, "the reason is under the question once, not once per refusal");
    assert.equal(stubborn.lines.at(-1), `escalation panel not sent · ${LABEL} · the dialog on screen takes its buttons, not typed words`);
  }),
);

test(
  "the escalation's panel: a click that did not land reopens it on the dialog that is up now",
  withState(async () => {
    const shown = await duePanel(DIALOG, 11_200_000);
    const changed = { status: 1, stale: true, reason: "changed", screen: NEXT_DIALOG, stderr: "dialog changed since this ping" };
    const { opened, sent, lines } = await panelWith(shown, [{ kind: "button", index: 0 }, { kind: "button", index: 1 }], [changed, OK]);
    assert.equal(opened.length, 2);
    assert.equal(opened[1].title, opened[0].title);
    assert.match(opened[1].body, /^这类弹框平时由[^\n]+\n\n[\s\S]*podman machine start/);
    assert.equal(opened[1].options.length, 3);
    assert.equal(sent[1].options.fingerprint, dialogFingerprint(NEXT_DIALOG));
    assert.equal(sent[1].text, "2");
    assert.deepEqual(lines, [
      `escalation panel not sent · ${LABEL} · the dialog changed`,
      `escalation panel follows on · ${LABEL} · showing the dialog that is up now`,
      `escalation panel sent · ${LABEL}`,
    ]);

    // Answered by someone else in the meantime: nothing to reopen on.
    const gone = await panelWith(shown, [{ kind: "button", index: 0 }], [{ status: 1, stale: true, reason: "gone", screen: ANSWERED }]);
    assert.equal(gone.opened.length, 1);
    assert.deepEqual(gone.lines, [
      `escalation panel not sent · ${LABEL} · the dialog was already answered`,
      `escalation panel closed · ${LABEL} · nothing left to answer`,
    ]);
  }),
);

test(
  "the escalation's panel: a refused approval, keys herdr would not take, and a panel nobody answered each say so",
  withState(async () => {
    const shown = await duePanel(DIALOG, 11_300_000);
    const declined = await panelWith(shown, [{ kind: "text", text: "换个办法" }], [{ ...OK, declined: true }]);
    assert.equal(declined.opened.length, 1);
    assert.deepEqual(declined.lines, [`escalation panel declined · ${LABEL} · the words went in as what to do instead`]);

    const lost = await panelWith(shown, [{ kind: "text", text: "换个办法" }], [{ status: 1, declined: true, stderr: "the pane is still waiting on something, so the words were not sent" }]);
    assert.deepEqual(lost.lines, [`escalation panel declined · ${LABEL} · the words did not go in: the pane is still waiting on something, so the words were not sent`]);

    const failed = await panelWith(shown, [{ kind: "button", index: 0 }], [{ status: 1, stderr: "pane is gone" }]);
    assert.deepEqual(failed.lines, [`error: escalation panel delivery failed · ${LABEL}: pane is gone`]);

    const closed = await panelWith(shown, [{ kind: "resolved", reason: "moved-on" }], []);
    assert.equal(closed.sent.length, 0);
    assert.deepEqual(closed.lines, [`escalation panel closed · ${LABEL} · moved-on`]);
    const timedOut = await panelWith(shown, [], []);
    assert.deepEqual(timedOut.lines, [`escalation panel closed · ${LABEL} · timeout`]);
  }),
);

test(
  "the escalation's panel closes when its dialog has left the screen twice in a row, not on a blank read",
  withState(async () => {
    const t0 = 11_400_000;
    arm("w7M:p1", "worker", "api-e2e", DIALOG, t0);
    const screens = { "w7M:p1": DIALOG };
    const w = world({ screens });
    await w.pass(t0 + 10 * MINUTE, { channels: [], panelReady: true });
    const { opened } = await panelWith(w.panels[0], [], []);
    const { until } = opened[0];
    assert.equal(until(), false, "the dialog is up");
    screens["w7M:p1"] = ANSWERED;
    assert.equal(until(), false, "one read without it is not a verdict");
    screens["w7M:p1"] = "";
    assert.equal(until(), false, "a blank read counts as neither");
    screens["w7M:p1"] = DIALOG;
    assert.equal(until(), false, "and seeing it again starts the count over");
    screens["w7M:p1"] = ANSWERED;
    assert.equal(until(), false);
    assert.equal(until(), "moved-on");
  }),
);

test(
  "the escalation's panel closes once its agent has left the pane, though the shell reads like a dialog",
  withState(async () => {
    const t0 = 11_450_000;
    arm("w7M:p1", "worker", "api-e2e", DIALOG, t0);
    const screens = { "w7M:p1": DIALOG };
    const gone = [];
    const w = world({ screens, agentless: gone });
    await w.pass(t0 + 10 * MINUTE, { channels: [], panelReady: true });
    const { opened } = await panelWith(w.panels[0], [], []);
    const { until } = opened[0];
    assert.equal(until(), false, "the dialog is up");
    screens["w7M:p1"] = SHELL;
    gone.push("w7M:p1");
    assert.equal(until(), false, "one read is not a verdict");
    assert.equal(until(), "moved-on");
  }),
);

test(
  "the escalation's panel for a question asked by message: its questions one after another, up until a message answers it",
  withState(async () => {
    const t0 = 11_500_000;
    const two = {
      call: ASKED_CALL,
      questions: [
        { title: "用哪种语言？", options: ["Rust", "Go"], text: "用哪种语言？\n\n1. Rust\n2. Go" },
        { title: "用哪个数据库？", options: [], text: "用哪个数据库？" },
      ],
    };
    const questions = two.questions.map(({ title, options }) => ({ title, options }));
    armAsked(t0);
    // The turn has ended: the question is off the screen and still unanswered.
    const ended = ["• 问题已经发出，等你回复。", "", "› ", "", "  gpt-5.1 high · ~/repo"].join("\n");
    const w = world({ screens: { "w7Q:p1": ended }, status: "done" });
    assert.deepEqual(await w.pass(t0 + 10 * MINUTE, { asked: () => two, channels: [], panelReady: true }), [{ paneId: "w7Q:p1", outcome: "panel" }]);
    const shown = w.panels[0];
    const more = { item: 1, answers: ["Go"], questions };
    let answered = "open";
    const { opened, sent, lines } = await panelWith(shown, [{ kind: "button", index: 1 }, { kind: "text", text: "SQLite 就行" }], [{ ...OK, more }, OK], { state: () => answered });
    assert.equal(opened.length, 2);
    assert.match(opened[0].body, /\n\n用哪种语言？\n\n1\. Rust\n2\. Go/);
    assert.match(opened[1].body, /^这类弹框平时由[^\n]+\n\n用哪个数据库？$/);
    assert.deepEqual(opened[1].options, [], "a question with no choices takes typed words only");
    assert.equal(opened[1].callId, "call_q1");
    assert.deepEqual(sent[0].options.asked, { item: 0, answers: [], questions });
    assert.equal(sent[0].options.call.id, "call_q1");
    assert.equal(sent[0].text, "2");
    assert.deepEqual(sent[1].options.asked, more);
    assert.equal(sent[1].text, "SQLite 就行");
    const label = "worker · cx-ask · repo · cx-ask";
    assert.deepEqual(lines, [
      `escalation panel noted · ${label} · question 1 of 2 has its answer`,
      `escalation panel follows on · ${label} · question 2 of 2`,
      `escalation panel sent · ${label}`,
    ]);
    // No dialog was ever on screen: the panel stays for as long as the session
    // says no message has followed the question, and goes once one has.
    const { until } = opened[0];
    assert.equal(until(), false);
    assert.equal(until(), false);
    answered = "answered";
    assert.equal(until(), false);
    assert.equal(until(), "moved-on");
  }),
);
