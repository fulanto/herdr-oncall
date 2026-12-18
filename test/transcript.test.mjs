import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  askedPing,
  askedQuestion,
  callState,
  capAnswer,
  claudeLastAnswer,
  claudePendingCalls,
  claudeProcessSession,
  claudeSubagentFiles,
  codexLastAnswer,
  codexAskedCalls,
  codexPendingCalls,
  ensureIntegrations,
  extractAgentSession,
  extractPanePids,
  missingIntegrations,
  paneAgentName,
  paneSession,
  pendingDialog,
  readSessionTail,
  sessionAnswer,
  sessionDialogBody,
  sessionFile,
} from "../src/lib/index.mjs";

async function withHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), "oncall-sessions-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

// The shapes the agents write, cut down to the fields that matter.
const codex = {
  started: { type: "event_msg", payload: { type: "task_started", turn_id: "t" } },
  reply: {
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "draft" }] },
  },
  complete: (text) => ({ type: "event_msg", payload: { type: "task_complete", last_agent_message: text } }),
  tokens: { type: "event_msg", payload: { type: "token_count" } },
};

const claude = {
  prompt: (text) => ({ type: "user", message: { role: "user", content: text } }),
  assistant: (blocks, stop) => ({
    type: "assistant",
    message: { role: "assistant", content: blocks, stop_reason: stop },
  }),
  toolResult: { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
  system: { type: "system" },
};

const session = (agent, kind, value) => ({ result: { agent: { pane_id: "w1:p1", agent_session: { agent, kind, source: `herdr:${agent}`, value } } } });

test("the pane's session comes from either herdr shape, and only when well formed", () => {
  assert.deepEqual(extractAgentSession(session("codex", "id", "01a1")), { agent: "codex", kind: "id", value: "01a1" });
  assert.deepEqual(
    extractAgentSession({ result: { pane: { agent_session: { agent: "claude", kind: "path", value: "/t.jsonl" } } } }),
    { agent: "claude", kind: "path", value: "/t.jsonl" },
  );
  assert.equal(extractAgentSession({ result: { agent: { pane_id: "w1:p1" } } }), undefined, "no integration, no session");
  assert.equal(extractAgentSession(session("codex", "url", "x")), undefined);
  assert.equal(extractAgentSession(session("codex", "id", "")), undefined);

  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    return { status: 0, stdout: JSON.stringify(session("codex", "id", "01a1")) };
  };
  assert.deepEqual(paneSession("w1:p1", { run }), { agent: "codex", kind: "id", value: "01a1" });
  assert.deepEqual(calls, ["agent get w1:p1"]);
});

// `herdr pane process-info` as Herdr prints it, cut down: the group leader is
// the agent, the rest are its helpers.
const PROCESS_INFO = {
  result: {
    process_info: {
      foreground_process_group_id: 44426,
      foreground_processes: [
        { argv0: "caffeinate", name: "caffeinate", pid: 61422 },
        { argv0: "claude", name: "2.1.301", pid: 44426 },
      ],
      pane_id: "wN:p1",
      shell_pid: 24782,
    },
    type: "pane_process_info",
  },
};

test("a Claude pane is tied to its session through Claude Code's own process record", async () => {
  assert.deepEqual(extractPanePids(PROCESS_INFO), [44426, 61422]);
  await withHome(async (home) => {
    mkdirSync(join(home, "sessions"));
    writeFileSync(
      join(home, "sessions", "44426.json"),
      JSON.stringify({ pid: 44426, sessionId: "f5d4ce09-9f6b", cwd: "/repo", kind: "interactive" }),
    );
    const env = { CLAUDE_CONFIG_DIR: home };
    assert.deepEqual(claudeProcessSession([44426, 61422], env), { agent: "claude", kind: "id", value: "f5d4ce09-9f6b" });
    assert.equal(claudeProcessSession([61422], env), undefined, "no record for a helper process");

    // No integration reported a session; Herdr only knows the pane runs Claude.
    const calls = [];
    const run = (args) => {
      calls.push(args.join(" "));
      if (args[1] === "process-info") {
        return { status: 0, stdout: JSON.stringify(PROCESS_INFO) };
      }
      return { status: 0, stdout: JSON.stringify({ result: { agent: { agent: "claude", pane_id: "wN:p1" } } }) };
    };
    assert.deepEqual(paneSession("wN:p1", { run, env }), { agent: "claude", kind: "id", value: "f5d4ce09-9f6b" });
    assert.ok(calls.includes("pane process-info --pane wN:p1"));

    // A one-shot `claude -p` a tool started is not the conversation.
    writeFileSync(join(home, "sessions", "44426.json"), JSON.stringify({ sessionId: "x-1", kind: "print" }));
    assert.equal(claudeProcessSession([44426], env), undefined);
  });
});

test("a Codex pane with no reported session is left to the screen", () => {
  const run = (args) =>
    args[1] === "process-info"
      ? { status: 0, stdout: JSON.stringify(PROCESS_INFO) }
      : { status: 0, stdout: JSON.stringify({ result: { agent: { agent: "codex", pane_id: "wN:p1" } } }) };
  assert.equal(paneSession("wN:p1", { run }), undefined);
  // …and named as Codex, which is what lets the done hook put the integration
  // in for the sessions that come after it.
  assert.equal(paneAgentName("wN:p1", run), "codex");
  assert.equal(paneAgentName("wN:p1", () => ({ status: 1, stdout: "" })), undefined);
});

test("a Claude session already running before any setup still yields its answer", async () => {
  await withHome(async (home) => {
    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "projects", "-repo"), { recursive: true });
    writeFileSync(join(home, "sessions", "44426.json"), JSON.stringify({ sessionId: "s-1", kind: "interactive" }));
    writeFileSync(
      join(home, "projects", "-repo", "s-1.jsonl"),
      jsonl([claude.prompt("go"), claude.assistant([{ type: "text", text: "Done: 3 files changed." }], "end_turn")]),
    );
    const run = (args) =>
      args[1] === "process-info"
        ? { status: 0, stdout: JSON.stringify(PROCESS_INFO) }
        : { status: 0, stdout: JSON.stringify({ result: { agent: { agent: "claude" } } }) };
    assert.equal(
      await sessionAnswer("wN:p1", { run, env: { CLAUDE_CONFIG_DIR: home }, wait: async () => {} }),
      "Done: 3 files changed.",
    );
  });
});

test("a session id leads to the agent's own file", async () => {
  await withHome((home) => {
    const claudeDir = join(home, "claude");
    mkdirSync(join(claudeDir, "projects", "-Users-me-repo"), { recursive: true });
    writeFileSync(join(claudeDir, "projects", "-Users-me-repo", "abc-123.jsonl"), "");

    const codexDir = join(home, "codex");
    mkdirSync(join(codexDir, "sessions", "2026", "10", "19"), { recursive: true });
    mkdirSync(join(codexDir, "sessions", "2026", "10", "20"), { recursive: true });
    writeFileSync(join(codexDir, "sessions", "2026", "10", "19", "rollout-2026-10-19T16-09-57-01a1-old.jsonl"), "");
    // A fork names its parent first; looking up the parent must not land here.
    writeFileSync(join(codexDir, "sessions", "2026", "10", "20", "rollout-2026-10-20T15-52-29-01a1-old_01a1-new.jsonl"), "");

    const env = { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir };
    assert.match(sessionFile({ agent: "claude", kind: "id", value: "abc-123" }, env), /-Users-me-repo\/abc-123\.jsonl$/);
    assert.match(sessionFile({ agent: "codex", kind: "id", value: "01a1-old" }, env), /10\/19\/rollout-.*-01a1-old\.jsonl$/);
    assert.match(sessionFile({ agent: "codex", kind: "id", value: "01a1-new" }, env), /10\/20\/rollout-.*_01a1-new\.jsonl$/);
    assert.equal(sessionFile({ agent: "codex", kind: "id", value: "missing" }, env), undefined);
    assert.equal(sessionFile({ agent: "codex", kind: "id", value: "../../etc/passwd" }, env), undefined);
    assert.equal(sessionFile({ agent: "pi", kind: "id", value: "abc-123" }, env), undefined);

    const path = join(claudeDir, "projects", "-Users-me-repo", "abc-123.jsonl");
    assert.equal(sessionFile({ agent: "claude", kind: "path", value: path }, env), path);
    assert.equal(sessionFile({ agent: "claude", kind: "path", value: join(home, "gone.jsonl") }, env), undefined);
  });
});

test("Codex's answer is the last task_complete, and only once the turn is written", () => {
  assert.equal(
    codexLastAnswer([codex.started, codex.reply, codex.complete("相较 1.4.0 标签，主要更新：\n• 支持多个账号切换"), codex.tokens]),
    "相较 1.4.0 标签，主要更新：\n• 支持多个账号切换",
  );
  // The next turn has started and not finished: its answer is not in the file
  // yet, and the previous turn's must not stand in for it.
  assert.equal(codexLastAnswer([codex.started, codex.complete("old"), codex.started, codex.reply]), undefined);
  assert.equal(codexLastAnswer([codex.started, codex.complete("")]), undefined);
  assert.equal(codexLastAnswer([]), undefined);
});

test("Claude's answer is the closing message, without the narration before its tool calls", () => {
  const records = [
    claude.prompt("summarise the release"),
    claude.assistant([{ type: "text", text: "I'll read the changelog first." }], "tool_use"),
    claude.assistant([{ type: "tool_use", name: "Read" }], "tool_use"),
    claude.toolResult,
    claude.assistant([{ type: "thinking", thinking: "…" }], "end_turn"),
    claude.assistant([{ type: "text", text: "Three changes since 1.0.2:" }], "end_turn"),
    claude.assistant([{ type: "text", text: "- faster sync" }], "end_turn"),
    claude.system,
    // A subagent's records are not the turn.
    { ...claude.assistant([{ type: "text", text: "subagent chatter" }], "end_turn"), isSidechain: true },
  ];
  assert.equal(claudeLastAnswer(records), "Three changes since 1.0.2:\n\n- faster sync");
  // Still running: a tool result came back and nothing has answered it yet.
  assert.equal(claudeLastAnswer(records.slice(0, 4)), undefined);
  assert.equal(claudeLastAnswer([claude.prompt("next")]), undefined);
});

test("only the end of a long session file is read, without its cut first line", async () => {
  await withHome((home) => {
    const path = join(home, "s.jsonl");
    const filler = { type: "event_msg", payload: { type: "token_count", pad: "x".repeat(200) } };
    writeFileSync(path, jsonl([...Array(50).fill(filler), codex.started, codex.complete("done")]));
    const records = readSessionTail(path, 1024);
    assert.ok(records.length < 52, "not the whole file");
    assert.ok(records.every((record) => record && typeof record === "object"));
    assert.equal(codexLastAnswer(records), "done");
    assert.deepEqual(readSessionTail(join(home, "missing.jsonl")), []);
  });
});

test("the answer is read again while the agent finishes writing the turn", async () => {
  await withHome(async (home) => {
    const codexDir = join(home, "codex");
    const day = join(codexDir, "sessions", "2026", "10", "20");
    mkdirSync(day, { recursive: true });
    const path = join(day, "rollout-2026-10-20T15-53-18-01a1584c.jsonl");
    writeFileSync(path, jsonl([codex.complete("previous turn"), codex.started, codex.reply]));
    const run = () => ({ status: 0, stdout: JSON.stringify(session("codex", "id", "01a1584c")) });
    const waits = [];
    const answer = await sessionAnswer("w1:p1", {
      run,
      env: { CODEX_HOME: codexDir },
      wait: async (ms) => {
        waits.push(ms);
        // The turn lands in the file while the hook is waiting.
        appendFileSync(path, jsonl([codex.complete("this turn")]));
      },
    });
    assert.equal(answer, "this turn", "never the previous turn's answer");
    assert.deepEqual(waits, [500]);
  });
});

test("no reported session, or a turn that never lands, leaves it to the screen", async () => {
  const noSession = () => ({ status: 0, stdout: JSON.stringify({ result: { agent: { pane_id: "w1:p1" } } }) });
  assert.equal(await sessionAnswer("w1:p1", { run: noSession, wait: async () => {} }), undefined);

  await withHome(async (home) => {
    const day = join(home, "sessions", "2026", "10", "20");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, "rollout-x-01a1.jsonl"), jsonl([codex.started]));
    const run = () => ({ status: 0, stdout: JSON.stringify(session("codex", "id", "01a1")) });
    const waits = [];
    const answer = await sessionAnswer("w1:p1", {
      run,
      env: { CODEX_HOME: home },
      attempts: 3,
      wait: async (ms) => waits.push(ms),
    });
    assert.equal(answer, undefined);
    assert.equal(waits.length, 2, "bounded retries");
  });
});

test("a long answer keeps its beginning", () => {
  assert.equal(capAnswer("short"), "short");
  const long = `${"a".repeat(3000)}${"b".repeat(1000)}`;
  const capped = capAnswer(long);
  assert.ok(capped.startsWith("aaa"));
  assert.ok(capped.endsWith("\n…"));
  assert.ok(capped.length <= 3203);
});

test("only Codex is installed for, only when this machine uses it, and only when missing", async () => {
  await withHome((home) => {
    const status = (codex) =>
      [
        "pi: not installed (/x/.pi/agent/extensions/herdr-agent-state.ts)",
        "claude: not installed (/x/.claude/hooks/herdr-agent-state.sh)",
        `codex: ${codex} (/x/.codex/herdr-agent-state.sh)`,
      ].join("\n");
    const env = { HOME: home };
    // ~/.codex does not exist yet: Codex is not in use here.
    assert.deepEqual(missingIntegrations({ run: () => ({ status: 0, stdout: status("not installed") }), env }), []);

    mkdirSync(join(home, ".codex"));
    // Claude Code is never asked for: its own process record is enough.
    assert.deepEqual(missingIntegrations({ run: () => ({ status: 0, stdout: status("not installed") }), env }), ["codex"]);
    assert.deepEqual(missingIntegrations({ run: () => ({ status: 0, stdout: status("outdated (v4)") }), env }), ["codex"]);
    assert.deepEqual(missingIntegrations({ run: () => ({ status: 0, stdout: status("current (v10)") }), env }), []);
    assert.deepEqual(missingIntegrations({ run: () => ({ status: 1, stdout: "" }), env }), []);
  });
});

test("the Codex integration is installed for the user, unless they said not to", async () => {
  await withHome((home) => {
    mkdirSync(join(home, ".codex"));
    const env = { HOME: home };
    const calls = [];
    const run = (args) => {
      calls.push(args.join(" "));
      if (args[1] === "status") {
        return { status: 0, stdout: "codex: not installed (/x)" };
      }
      return { status: 0, stdout: "installed codex integration hook" };
    };
    assert.deepEqual(ensureIntegrations({ run, env, enabled: true }), { installed: ["codex"], failed: [] });
    assert.deepEqual(calls, ["integration status", "integration install codex"]);

    const refused = ensureIntegrations({
      run: (args) => (args[1] === "status" ? { status: 0, stdout: "codex: not installed (/x)" } : { status: 1, stderr: "no codex dir" }),
      env,
      enabled: true,
    });
    assert.deepEqual(refused, { installed: [], failed: [{ agent: "codex", detail: "no codex dir" }] });

    const untouched = [];
    assert.deepEqual(ensureIntegrations({ run: (args) => untouched.push(args) && {}, env, enabled: false }), {
      installed: [],
      failed: [],
    });
    assert.deepEqual(untouched, [], "INSTALL_AGENT_INTEGRATION=0 means no herdr call at all");
  });
});

// --- blocked: the dialog's subject from the session -------------------------

const LONG_COMMAND = "rm -rf -- build/ && npm run build && npm run test:e2e -- --grep checkout --reporter=dot --retries=2 --workers=4";

const bashUse = (id, command, description) => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: { command, description },
});

// What Claude Code draws for that call: the command cut at the pane's width.
const BASH_DIALOG = [
  "⏺ Bash(rm -rf -- build/ && npm run build && npm run test:e2e -- --grep checkout…)",
  "",
  " Bash command",
  "",
  "   rm -rf -- build/ && npm run build && npm run test:e2e -- --grep checkout …",
  "   Rebuild and run the checkout e2e suite",
  "",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don't ask again for npm run commands in /repo",
  "   3. No, and tell Claude what to do differently (esc)",
].join("\n");

test("Claude's open calls are the ones in this turn with no result yet", () => {
  const prompt = claude.prompt("rebuild and test");
  const calls = claudePendingCalls([
    prompt,
    claude.assistant([{ type: "text", text: "Rebuilding." }, bashUse("t1", "ls build"), bashUse("t2", LONG_COMMAND)], "tool_use"),
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
  ]);
  assert.deepEqual(calls.map((call) => call.input.command), [LONG_COMMAND]);
  // An earlier turn's call is not this turn's, answered or not.
  assert.deepEqual(claudePendingCalls([claude.assistant([bashUse("old", "rm -rf /tmp/x")], "tool_use"), prompt]), []);
  assert.deepEqual(claudePendingCalls([prompt, claude.assistant([{ type: "text", text: "done" }], "end_turn")]), []);
});

test("Codex's open calls are this turn's calls with no output", () => {
  const call = (id, name, args) => ({ type: "response_item", payload: { type: "function_call", name, call_id: id, arguments: JSON.stringify(args) } });
  const output = (id) => ({ type: "response_item", payload: { type: "function_call_output", call_id: id, output: "ok" } });
  const records = [
    codex.started,
    call("c1", "exec_command", { cmd: "ls" }),
    output("c1"),
    call("c2", "exec_command", { cmd: "git push --force", workdir: "/repo", justification: "Publish the fix" }),
  ];
  assert.deepEqual(codexPendingCalls(records), [
    { id: "c2", name: "exec_command", input: { cmd: "git push --force", workdir: "/repo", justification: "Publish the fix" } },
  ]);
  assert.deepEqual(codexPendingCalls([...records, output("c2"), codex.complete("pushed")]), []);
});

// Codex's request_user_input_async, as 0.173.0 writes it (a real session, cut
// down): the call, its output in the same second, and the answer later as a
// user message: the expanded question's own reply, or whatever was sent from
// the prompt box.
const asked = {
  call: (id, questions) => ({
    type: "response_item",
    payload: { type: "function_call", name: "request_user_input_async", call_id: id, arguments: JSON.stringify({ questions }) },
  }),
  accepted: (id) => ({ type: "response_item", payload: { type: "function_call_output", call_id: id, output: '{"accepted":true}' } }),
  user: (text) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }),
  eventUser: (message) => ({ type: "event_msg", payload: { type: "user_message", message } }),
  reply: (id, item, question, answer) =>
    asked.user(
      `<send_user_message_question_reply>\n${JSON.stringify([
        { answer, question, questionItemId: JSON.stringify(["request_user_input_async", id, item]) },
      ])}\n</send_user_message_question_reply>`,
    ),
  exec: { type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "x9", input: 'await tools.exec_command({cmd:"sleep 280"})' } },
  execOutput: { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "x9", output: "Script running" } },
};
const boardTracking = '[看板] 追踪事件（不是用户的话，按"追踪与转达"逐行处理）：EVENT orch-cleanisp-content rollup:完成 @10:37:19';
const boardAttach = "[看板] 接上";
const DINNER = [{ title: "晚饭吃什么？", options: ["面条", "米饭"] }];
const TWO = [
  { title: "用哪种语言？", options: ["Rust", "Go"] },
  { title: "用哪个数据库？", options: ["Postgres", "SQLite"] },
];

test("a question Codex asked by message is open until the user's next message, whatever its output says", () => {
  const turn = [codex.started, asked.user("ask me about dinner"), asked.call("q1", DINNER), asked.accepted("q1"), asked.exec, asked.execOutput];
  const open = [{ id: "q1", name: "request_user_input_async", input: { questions: DINNER }, waits: "message" }];
  assert.deepEqual(codexAskedCalls(turn), open);
  // It is not one of the calls a dialog on screen can be about.
  assert.deepEqual(codexPendingCalls(turn), []);
  // Answered from the folded-out question and answered from the prompt box:
  // each is a user message, and closes it.
  assert.deepEqual(codexAskedCalls([...turn, asked.reply("q1", 0, "晚饭吃什么？", "面条")]), []);
  assert.deepEqual(codexAskedCalls([...turn, asked.user("[飞书] 随便，你定")]), []);
  assert.deepEqual(codexAskedCalls([...turn, { type: "event_msg", payload: { type: "user_message", message: "随便" } }]), []);
  // The turn ending does not, nor does its being interrupted: a main session
  // that asks and ends its turn at once still wants the answer.
  assert.deepEqual(codexAskedCalls([...turn, codex.complete("WAITING")]), open);
  assert.deepEqual(codexAskedCalls([...turn, { type: "event_msg", payload: { type: "turn_aborted" } }]), open);
  // The message that starts the next turn is its answer.
  assert.deepEqual(codexAskedCalls([...turn, codex.complete("WAITING"), codex.started, asked.user("[飞书] 下午吧")]), []);
  // Two asked with nothing said in between: the older one first.
  assert.deepEqual(
    codexAskedCalls([...turn, asked.call("q2", TWO), asked.accepted("q2")]).map((call) => call.id),
    ["q1", "q2"],
  );
});

test("board tracking and attach messages do not answer a Codex question", () => {
  const turn = [codex.started, asked.call("q-board", DINNER), asked.accepted("q-board")];
  const open = [{ id: "q-board", name: "request_user_input_async", input: { questions: DINNER }, waits: "message" }];
  assert.deepEqual(codexAskedCalls([...turn, asked.user(boardTracking)]), open);
  assert.deepEqual(codexAskedCalls([...turn, { type: "event_msg", payload: { type: "user_message", message: boardAttach } }]), open);
  assert.deepEqual(codexAskedCalls([...turn, asked.user("")]), []);
  assert.deepEqual(codexAskedCalls([...turn, asked.eventUser("")]), []);
  assert.deepEqual(codexAskedCalls([...turn, asked.user("[看板] 收尾：orch-cleanisp-content")]), []);
  assert.deepEqual(codexAskedCalls([...turn, asked.user("[飞书] 暂不推送")]), []);
  assert.deepEqual(codexAskedCalls([...turn, asked.user("[看板] 追踪事件：请人工确认")]), []);
  assert.deepEqual(codexAskedCalls([...turn, asked.user("[飞书] 接上")]), []);
});

test("board automation leaves the question card usable until a real answer", async () => {
  await withHome(async (home) => {
    const file = join(home, "rollout-board-card.jsonl");
    const call = { agent: "codex", file, id: "q-card", name: "request_user_input_async", asks: true, sidechain: false, waits: "message" };
    const turn = [codex.started, asked.call("q-card", DINNER), asked.accepted("q-card")];
    writeFileSync(file, jsonl([...turn, asked.user(boardTracking)]));
    assert.equal(callState(call), "open");
    appendFileSync(file, jsonl([asked.eventUser(boardAttach)]));
    assert.equal(callState(call), "open");
    appendFileSync(file, jsonl([asked.user("[飞书] 暂不推送")]));
    assert.equal(callState(call), "answered");
  });
});

test("a question asked by message is never taken for the dialog on screen", () => {
  // The question is still open when an approval comes up under it, its title
  // still in the transcript above: the dialog is not about that call.
  const screen = ["? 晚饭吃什么？", "", "  • 面条", "  • 米饭", "", "  Would you like to run the following command?", "", "  $ sleep 280", "", "› 1. Yes, proceed (y)", "  2. No (esc)"].join("\n");
  assert.equal(pendingDialog("codex", [codex.started, asked.call("q1", DINNER), asked.accepted("q1"), asked.exec], screen), undefined);
});

test("the question a Codex pane is waiting on comes from its session, with its choices", async () => {
  await withHome(async (home) => {
    const dir = join(home, "sessions", "2026", "12", "09");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "rollout-2026-12-09T12-38-53-01a25918-e457-7881-88b6-d075973359d0.jsonl");
    const NAME = { title: "你想给仓库起什么名字？" };
    writeFileSync(path, jsonl([codex.started, asked.user("ask both"), asked.call("q2", [...TWO, NAME]), asked.accepted("q2")]));
    const run = () => ({ status: 0, stdout: JSON.stringify(session("codex", "id", "01a25918-e457-7881-88b6-d075973359d0")) });
    const env = { CODEX_HOME: home };
    const found = askedQuestion("w1:p1", { run, env });
    assert.deepEqual(found.call, { agent: "codex", file: path, id: "q2", name: "request_user_input_async", asks: true, sidechain: false, waits: "message" });
    assert.deepEqual(found.questions, [
      { title: "用哪种语言？", options: ["Rust", "Go"], text: "用哪种语言？\n\n1. Rust\n2. Go" },
      { title: "用哪个数据库？", options: ["Postgres", "SQLite"], text: "用哪个数据库？\n\n1. Postgres\n2. SQLite" },
      { title: "你想给仓库起什么名字？", options: [], text: "你想给仓库起什么名字？" },
    ]);
    assert.equal(callState(found.call), "open");

    // The turn ends with nothing answered, and the question leaves the screen:
    // it is still what the pane has asked.
    appendFileSync(path, jsonl([codex.complete("等你回复")]));
    assert.equal(askedQuestion("w1:p1", { run, env })?.call.id, "q2", "the turn ended");
    assert.equal(callState(found.call), "open");

    // Codex writes the answers to one call together, one message per question.
    appendFileSync(path, jsonl([codex.started, asked.reply("q2", 0, "用哪种语言？", "Rust"), asked.reply("q2", 1, "用哪个数据库？", "都不用")]));
    assert.equal(askedQuestion("w1:p1", { run, env }), undefined);
    assert.equal(callState(found.call), "answered");
    assert.equal(callState({ ...found.call, id: "q-gone" }), "unknown", "a call the record no longer holds");

    // A Claude Code pane has no such call, and a pane with no session nothing to read.
    assert.equal(askedQuestion("w1:p1", { run: () => ({ status: 0, stdout: JSON.stringify(session("claude", "path", path)) }), env }), undefined);
    assert.equal(askedQuestion("w1:p1", { run: () => ({ status: 1 }), env }), undefined);
  });
});

// The tool's contract is that the reply arrives as a new message. Codex takes
// the question off the screen when the turn ends, and the real main session
// ended its turn right after asking in two of six recorded calls: the ping
// must still take the answer then.
test("a question asked by message is answered by a user message after it, and by nothing else", async () => {
  await withHome(async (home) => {
    const path = join(home, "rollout-q.jsonl");
    const call = { agent: "codex", file: path, id: "q1", name: "request_user_input_async", asks: true, sidechain: false, waits: "message" };
    const turn = [codex.started, asked.user("ask me about dinner"), asked.call("q1", DINNER), asked.accepted("q1")];
    writeFileSync(path, jsonl(turn));
    assert.equal(callState(call), "open");
    // The turn going on, ending, being interrupted, and the next one starting
    // on something that is not a user's message: none of it is an answer.
    appendFileSync(path, jsonl([asked.exec, asked.execOutput, codex.complete("WAITING")]));
    assert.equal(callState(call), "open", "the turn ended");
    assert.equal(codexAskedCalls(readSessionTail(path)).length, 1, "and it is still what the session has asked");
    appendFileSync(path, jsonl([{ type: "event_msg", payload: { type: "turn_aborted" } }, codex.started]));
    assert.equal(callState(call), "open");
    appendFileSync(path, jsonl([asked.user("[飞书] 面条")]));
    assert.equal(callState(call), "answered");

    // The message the turn began with is before the question, not after it.
    const fresh = join(home, "rollout-fresh.jsonl");
    writeFileSync(fresh, jsonl([codex.started, asked.user("ask me"), asked.call("q7", DINNER), asked.accepted("q7")]));
    assert.equal(callState({ ...call, file: fresh, id: "q7" }), "open");
    writeFileSync(fresh, jsonl([codex.started, asked.call("q7", DINNER), asked.accepted("q7"), { type: "event_msg", payload: { type: "user_message", message: "米饭" } }]));
    assert.equal(callState({ ...call, file: fresh, id: "q7" }), "answered");
  });
});

test("a question asked by message is pinged with its title and one numbered button per choice", () => {
  assert.deepEqual(askedPing(TWO, 1), {
    body: "用哪个数据库？\n\n1. Postgres\n2. SQLite",
    options: [
      { key: "1", send: "1", label: "Postgres" },
      { key: "2", send: "2", label: "SQLite" },
    ],
  });
  // No choices: the title alone, and nothing to press.
  assert.deepEqual(askedPing([{ title: "你想给仓库起什么名字？", options: [] }]), { body: "你想给仓库起什么名字？", options: [] });
});

test("the dialog's body is the whole call, and only the call that is on screen", () => {
  const records = [
    claude.prompt("go"),
    claude.assistant([bashUse("t1", "git status"), bashUse("t2", LONG_COMMAND, "Rebuild and run the checkout e2e suite")], "tool_use"),
  ];
  const found = pendingDialog("claude", records, BASH_DIALOG);
  assert.equal(found.text, `Bash · Rebuild and run the checkout e2e suite\n${LONG_COMMAND}`, "the command the screen cut short, whole");
  // Neither open call is what this dialog asks about: nothing from the session.
  const other = BASH_DIALOG.replaceAll("rm -rf -- build/ && npm run build && npm run test:e2e -- --grep checkout", "curl -X DELETE https://api");
  assert.equal(pendingDialog("claude", records, other), undefined);
});

test("a form's body is the question on screen, with every option's description", () => {
  const ask = {
    type: "tool_use",
    id: "q1",
    name: "AskUserQuestion",
    input: {
      questions: [
        { question: "Where should the result card go?", options: [{ label: "Inline", description: "In the thread" }, { label: "Pinned" }] },
        {
          question: "What should happen to the re-send button?",
          options: [
            { label: "Drop it", description: "A failed send gets a per-message retry instead, so the hover button has nothing left to do" },
            { label: "Keep it" },
          ],
        },
      ],
    },
  };
  const records = [claude.prompt("design it"), claude.assistant([ask], "tool_use")];
  // The form's second tab is the one up now.
  const screen = [
    "←  ☒ Result card  ☐ Resend  ✔ Submit  →",
    "",
    "What should happen to the re-send button?",
    "",
    "❯ 1. Drop it",
    "     A failed send gets a per-message retry instead, so the hover button",
    "  2. Keep it",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n");
  const found = pendingDialog("claude", records, screen);
  assert.equal(
    found.text,
    "What should happen to the re-send button?\n\n1. Drop it — A failed send gets a per-message retry instead, so the hover button has nothing left to do\n2. Keep it",
  );
});

test("Codex's code-mode exec is left to the screen; its plain calls are not", () => {
  const custom = { type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "x1", input: 'text(await tools.exec_command({cmd:"git push --force"}))' } };
  const screen = "Would you like to run the following command?\n\n  $ git push --force\n\n› 1. Yes, proceed (y)\n  2. No (esc)";
  assert.equal(pendingDialog("codex", [codex.started, custom], screen), undefined);

  const plain = {
    type: "response_item",
    payload: { type: "function_call", name: "exec_command", call_id: "x2", arguments: JSON.stringify({ cmd: "git push --force", workdir: "/repo" }) },
  };
  assert.equal(pendingDialog("codex", [codex.started, plain], screen).text, "Run\ngit push --force\nin /repo");
});

test("a blocked body is read from the pane's session, with the screen's question under it", async () => {
  await withHome(async (home) => {
    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "projects", "-repo"), { recursive: true });
    writeFileSync(join(home, "sessions", "44426.json"), JSON.stringify({ sessionId: "s-2", kind: "interactive" }));
    writeFileSync(
      join(home, "projects", "-repo", "s-2.jsonl"),
      jsonl([claude.prompt("go"), claude.assistant([bashUse("t1", LONG_COMMAND, "Rebuild and run the checkout e2e suite")], "tool_use")]),
    );
    const run = (args) =>
      args[1] === "process-info"
        ? { status: 0, stdout: JSON.stringify(PROCESS_INFO) }
        : { status: 0, stdout: JSON.stringify({ result: { agent: { agent: "claude" } } }) };
    const env = { CLAUDE_CONFIG_DIR: home };
    assert.equal(
      sessionDialogBody("wN:p1", BASH_DIALOG, { run, env }),
      `Bash · Rebuild and run the checkout e2e suite\n${LONG_COMMAND}\n\nDo you want to proceed?`,
    );
    // A pane whose session cannot be found leaves it to the screen.
    assert.equal(sessionDialogBody("wN:p1", BASH_DIALOG, { run: () => ({ status: 1 }), env }), undefined);
  });
});

// Reconstructed from a screenshot of a dialog a background subagent raised
// (names and paths changed). Its ping carried only the part below the second
// dashed rule — no command — because the subagent's calls live in their own
// transcript and the session's was the only one read.
const GREP = String.raw`grep -n "^import.*@/i18n\|^import i18n\|^import appI18n" 'src/routes/skills.create.$type.tsx' src/routes/skills.index.tsx; grep -n "formatQuotaExhausted" 'src/routes/skills.create.$type.tsx' | head -3`;
const SUBAGENT_DIALOG = [
  "─".repeat(100),
  " Bash command · from the code-writer agent                                                      2 of 3",
  ' Tip: auto mode handles these prompts for you — choose "switch to auto mode" below',
  " Check i18n imports in skills routes",
  "╌".repeat(100),
  String.raw` │ grep -n "^import.*@/i18n\|^import i18n\|^import appI18n" 'src/routes/skills.create.$type.tsx' src/routes/skills.index.tsx; grep -n`,
  ` │ "formatQuotaExhausted" 'src/routes/skills.create.$type.tsx' | head -3`,
  "╌".repeat(100),
  " Shell expansion syntax in paths requires manual approval",
  "",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, allow reading from /Users/me/acme/app/src/routes from this project",
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No",
  "",
  " Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background agents",
].join("\n");

const sidechain = (record) => ({ ...record, isSidechain: true });

test("a subagent's dialog is read from the subagent's own transcript", async () => {
  await withHome(async (home) => {
    mkdirSync(join(home, "sessions"));
    const project = join(home, "projects", "-repo");
    const subagents = join(project, "s-4", "subagents");
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(home, "sessions", "44426.json"), JSON.stringify({ sessionId: "s-4", kind: "interactive" }));
    // The main session: its open call is the Agent that started a subagent,
    // which is never what a permission dialog is about.
    writeFileSync(
      join(project, "s-4.jsonl"),
      jsonl([
        claude.prompt("build the points UI"),
        claude.assistant([{ type: "tool_use", id: "a1", name: "Agent", input: { description: "User-facing UI", subagent_type: "code-writer" } }], "tool_use"),
      ]),
    );
    // Two subagents with a dialog each queued ("2 of 3"): the one on screen wins.
    writeFileSync(
      join(subagents, "agent-one.jsonl"),
      jsonl([sidechain(claude.prompt("UI task")), sidechain(claude.assistant([bashUse("b1", GREP, "Check i18n imports in skills routes")], "tool_use"))]),
    );
    writeFileSync(join(subagents, "agent-one.meta.json"), JSON.stringify({ agentType: "code-writer" }));
    writeFileSync(
      join(subagents, "agent-two.jsonl"),
      jsonl([sidechain(claude.prompt("tests")), sidechain(claude.assistant([bashUse("b2", "npm run test -- quota", "Run the quota tests")], "tool_use"))]),
    );
    writeFileSync(join(subagents, "agent-two.meta.json"), JSON.stringify({ agentType: "test-writer" }));

    const run = (args) =>
      args[1] === "process-info"
        ? { status: 0, stdout: JSON.stringify(PROCESS_INFO) }
        : { status: 0, stdout: JSON.stringify({ result: { agent: { agent: "claude" } } }) };
    assert.equal(
      sessionDialogBody("wN:p1", SUBAGENT_DIALOG, { run, env: { CLAUDE_CONFIG_DIR: home } }),
      `Bash · Check i18n imports in skills routes · from the code-writer agent\n${GREP}\n\nDo you want to proceed?`,
    );
    assert.equal(claudeSubagentFiles(join(project, "s-4.jsonl")).length, 2);
  });
});

test("a tool with nothing to show is never matched by its name alone", () => {
  // "agent" is on the screen of every subagent dialog; the Agent call is not
  // what it asks about.
  const records = [claude.prompt("go"), claude.assistant([{ type: "tool_use", id: "a1", name: "Agent", input: { prompt: "x" } }], "tool_use")];
  assert.equal(pendingDialog("claude", records, SUBAGENT_DIALOG), undefined);
  const mcp = [claude.prompt("go"), claude.assistant([{ type: "tool_use", id: "m1", name: "mcp__db__execute_sql", input: { query: "select 1" } }], "tool_use")];
  assert.match(pendingDialog("claude", mcp, "db - execute_sql (MCP)\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No").text, /^mcp__db__execute_sql\n/);
});
