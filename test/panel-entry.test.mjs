import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { screenFixture } from "./helpers/screens.mjs";

// What is typed or clicked in the desktop panel, through the real hook
// (`bin/run-node.sh src/hooks/notify.mjs`), with nobody at the panel: the
// plugin root is a sandbox whose `bin/oncall-panel` is a stand-in that logs
// what it was asked to show and prints the next line of a list of answers.
// herdr is a stand-in too: one pane, showing a captured screen, that logs what
// is typed into it. Nothing here reaches a real pane, a real panel, the real
// state directory or the network.
//
// The panel only opens on a Mac (panelState), so that is where these run.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NO_NETWORK = join(ROOT, "test", "helpers", "no-network.mjs");
const PANE = "w1:p1";
const MAC = process.platform === "darwin";

function herdrScript(dir) {
  return [
    "#!/bin/sh",
    `dir='${dir}'`,
    'printf \'%s\\n\' "$*" >> "$dir/calls"',
    'case "$1 $2" in',
    '  "pane get")',
    '    echo "{\\"result\\":{\\"pane\\":{\\"agent_status\\":\\"$(cat "$dir/status")\\",\\"focused\\":false}}}"',
    "    exit 0 ;;",
    '  "pane read")',
    '    case "$*" in',
    '      *ansi*) cat "$dir/screen.ansi" 2>/dev/null || cat "$dir/screen" ;;',
    '      *) cat "$dir/screen" ;;',
    "    esac",
    "    exit 0 ;;",
    '  "agent get")',
    '    cat "$dir/agent.json"',
    "    exit 0 ;;",
    // Something went into the pane: it shows what the case says comes next.
    '  "pane send-keys"|"pane send-text"|"agent prompt")',
    '    if [ -f "$dir/then-screen" ]; then mv "$dir/then-screen" "$dir/screen"; fi',
    '    if [ -f "$dir/then-status" ]; then mv "$dir/then-status" "$dir/status"; fi',
    "    echo '{}'",
    "    exit 0 ;;",
    "esac",
    "exit 1",
  ].join("\n");
}

// The panel with nobody at it. Showing N writes its arguments to
// `panel-shown-N`, lets the pane change first when the case left a
// `panel-flip-N` (the dialog changed while the panel was up), and answers
// with line N of `panel-answers`; no line left is a panel nobody answered.
// With a `panel-hang-N` it stays up instead, as a panel does while nobody
// touches it, until the hook closes it.
function panelScript(dir) {
  return [
    "#!/bin/sh",
    `dir='${dir}'`,
    'n=$(( $(cat "$dir/panel-count" 2>/dev/null || echo 0) + 1 ))',
    'echo "$n" > "$dir/panel-count"',
    'printf \'%s\\n\' "$@" > "$dir/panel-shown-$n"',
    'if [ -f "$dir/panel-flip-$n" ]; then mv "$dir/panel-flip-$n" "$dir/screen"; fi',
    'if [ -f "$dir/panel-hang-$n" ]; then exec sleep 30; fi',
    'sed -n "${n}p" "$dir/panel-answers"',
  ].join("\n");
}

function sandbox({ screen, ansi, agent, answers, flips = {}, hangs = [], thenScreen, thenStatus }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oncall-panel-")));
  const config = join(dir, "config");
  const state = join(dir, "state");
  const plugin = join(dir, "plugin");
  for (const path of [config, state, join(plugin, "bin")]) {
    mkdirSync(path, { recursive: true });
  }
  // The plugin as Herdr installs it, except for the panel.
  symlinkSync(join(ROOT, "src"), join(plugin, "src"));
  copyFileSync(join(ROOT, "bin", "run-node.sh"), join(plugin, "bin", "run-node.sh"));
  copyFileSync(join(ROOT, ".env.example"), join(plugin, ".env.example"));
  copyFileSync(join(ROOT, "herdr-plugin.toml"), join(plugin, "herdr-plugin.toml"));
  const executable = (path, text) => {
    writeFileSync(path, text);
    chmodSync(path, 0o755);
  };
  executable(join(plugin, "bin", "oncall-panel"), panelScript(dir));
  executable(join(dir, "herdr"), herdrScript(dir));

  const put = (name, text) => writeFileSync(join(dir, name), text);
  put("screen", screen);
  if (ansi) {
    put("screen.ansi", ansi);
  }
  put("status", "blocked");
  put("agent.json", JSON.stringify({ result: { agent }, id: "1" }));
  put("panel-answers", `${answers.join("\n")}\n`);
  for (const [showing, text] of Object.entries(flips)) {
    put(`panel-flip-${showing}`, text);
  }
  for (const showing of hangs) {
    put(`panel-hang-${showing}`, "");
  }
  if (thenScreen) {
    put("then-screen", thenScreen);
  }
  if (thenStatus) {
    put("then-status", thenStatus);
  }

  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  const hook = (agentKind) =>
    new Promise((resolve, reject) => {
      const child = spawn("/bin/bash", ["bin/run-node.sh", "src/hooks/notify.mjs"], {
        cwd: plugin,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          NODE_OPTIONS: `--import "${NO_NETWORK}"`,
          HERDR_PLUGIN_ROOT: plugin,
          HERDR_PLUGIN_CONFIG_DIR: config,
          HERDR_PLUGIN_STATE_DIR: state,
          HERDR_BIN_PATH: join(dir, "herdr"),
          HERDR_ENV: "1",
          HERDR_PLUGIN_ID: "com.codreamer.herdr.oncall",
          HERDR_SOCKET_PATH: join(dir, "herdr.sock"),
          HERDR_PLUGIN_EVENT: "pane.agent_status_changed",
          HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: PANE, agent_status: "blocked", display_agent: agentKind } }),
          HERDR_PLUGIN_CONTEXT_JSON: "{}",
          // No phone: the panel is the only way an answer can come in, and
          // empty values beat a developer's own .env.
          CHANNEL: "telegram",
          TELEGRAM_BOT_TOKEN: "",
          TELEGRAM_CHAT_ID: "",
          FEISHU_APP_ID: "",
          FEISHU_APP_SECRET: "",
          FEISHU_OPEN_ID: "",
          MAIN_AGENT_NAME: "",
          AUTO_UPDATE: "0",
          INSTALL_AGENT_INTEGRATION: "0",
          DESKTOP_PANEL: "1",
          BLOCKED_DELAY_SEC: "5",
        },
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      // A hook that turns into a long-running process is a failure, not a hang.
      const guard = setTimeout(() => child.kill("SIGKILL"), 40_000);
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(guard);
        resolve({ code, out });
      });
    });

  const cleanup = () => {
    // The hook starts the poller as a self-heal; it must not outlive the case.
    const pid = Number(readFileSync(join(state, "poller.pid"), { encoding: "utf8", flag: "a+" }).trim()) || 0;
    if (pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    hook,
    cleanup,
    calls: () => read("calls"),
    typed: () =>
      read("calls")
        .split("\n")
        .filter((line) => /^pane send-(?:keys|text) |^agent prompt /.test(line)),
    shown: (n) => read(`panel-shown-${n}`),
    showings: () => Number(read("panel-count").trim() || 0),
  };
}

const CLAUDE = { name: "", pane_id: PANE, agent: "claude", agent_status: "blocked" };
const ANSWERED = ["⏺ Bash(chmod 640 cc-outside-1.txt)", "  ⎿  (No output)", "", "✻ Working…", "", "────────", "❯ ", "────────"].join("\n");

test("panel entry: words the dialog cannot take bring the panel back with why, and its button then answers", { skip: !MAC }, async () => {
  const box = sandbox({
    screen: screenFixture("claude-permission-amending"),
    agent: CLAUDE,
    answers: ["text:换个办法", "button:0"],
    thenScreen: ANSWERED,
    thenStatus: "working",
  });
  try {
    const { code, out } = await box.hook("claude");
    assert.equal(code, 0, out);
    assert.equal(box.showings(), 2, out);
    assert.doesNotMatch(box.shown(1), /请点按钮/);
    assert.match(box.shown(2), /Do you want to proceed\?[\s\S]*这个确认框不能用文字回答，请点按钮/, "the reason is under the question");
    assert.match(box.shown(2), /^1\. Yes$/m, "and the buttons are still there");
    assert.deepEqual(box.typed(), [`pane send-keys ${PANE} 1`], "the words were typed nowhere");
    assert.match(out, /^panel not sent · .* · the dialog on screen takes its buttons, not typed words$/m);
    assert.match(out, /^panel follows on · .* · the same dialog, its answer was not typed$/m);
    assert.match(out, /^panel sent · /m);
  } finally {
    box.cleanup();
  }
});

test("panel entry: words on a permission dialog refuse it, and nothing is read off the pane after that", { skip: !MAC }, async () => {
  const box = sandbox({ screen: screenFixture("claude-bash-permission"), agent: CLAUDE, answers: ["text:换个办法，不要改权限"] });
  try {
    const { code, out } = await box.hook("claude");
    assert.equal(code, 0, out);
    assert.equal(box.showings(), 1, out);
    assert.deepEqual(box.typed(), [
      `pane send-keys ${PANE} down down down`,
      `pane send-keys ${PANE} tab`,
      `pane send-text ${PANE} \x1b[200~换个办法，不要改权限\x1b[201~`,
      `pane send-keys ${PANE} enter`,
    ]);
    assert.match(out, /^panel declined · .* · the words went in as what to do instead$/m);
    // A refused approval is not followed like a form: what the agent prints
    // about the refusal is not its next question.
    const after = box.calls().split(`pane send-keys ${PANE} enter\n`)[1];
    assert.doesNotMatch(after, /pane read/, "the pane is not read again for a next question");
  } finally {
    box.cleanup();
  }
});

test("panel entry: a click that did not land shows the dialog that is up now, and presses that one", { skip: !MAC }, async () => {
  const box = sandbox({
    screen: screenFixture("claude-bash-permission"),
    agent: CLAUDE,
    answers: ["button:0", "button:1"],
    // The pane moved on to a question while the first panel was up.
    flips: { 1: screenFixture("claude-ask-single") },
    thenScreen: ANSWERED,
    thenStatus: "working",
  });
  try {
    const { code, out } = await box.hook("claude");
    assert.equal(code, 0, out);
    assert.equal(box.showings(), 2, out);
    assert.match(box.shown(1), /^1\. Yes$/m);
    assert.match(box.shown(2), /^2\. 香蕉$/m, "the second panel is the question now on the pane");
    assert.deepEqual(box.typed(), [`pane send-keys ${PANE} 2`], "the first click pressed nothing");
    assert.match(out, /^panel not sent · .* · the dialog changed$/m);
    assert.match(out, /^panel follows on · .* · showing the dialog that is up now$/m);
    assert.match(out, /^panel sent · /m);
  } finally {
    box.cleanup();
  }
});

test("panel entry: a dialog answered in the terminal while the panel is up closes the panel, and nothing is typed", { skip: !MAC }, async () => {
  const box = sandbox({
    screen: screenFixture("claude-bash-permission"),
    agent: CLAUDE,
    answers: [],
    // Nobody touches the panel, and the pane moves on under it.
    hangs: [1],
    flips: { 1: ANSWERED },
  });
  try {
    const { code, out } = await box.hook("claude");
    assert.equal(code, 0, out);
    assert.equal(box.showings(), 1, out);
    assert.deepEqual(box.typed(), []);
    // Two polls in a row without the dialog, two seconds apart, close it.
    assert.match(out, /^panel closed · .* · moved-on$/m);
    assert.doesNotMatch(out, /panel sent|panel not sent/);
  } finally {
    box.cleanup();
  }
});

test("panel entry: a question asked by message with two questions is shown one at a time and typed once", { skip: !MAC }, async () => {
  const box = sandbox({
    screen: screenFixture("codex-async-two-collapsed"),
    ansi: screenFixture("codex-async-two-collapsed", "ansi"),
    agent: {},
    answers: ["button:0", "text:都不用，换 MySQL 8"],
  });
  try {
    // The session is the only witness of such a question: herdr reports it
    // (as its Codex integration does), and the record has the call.
    const rollout = join(box.dir, "rollout.jsonl");
    const questions = [
      { title: "用哪种语言？", options: ["Rust", "Go"] },
      { title: "用哪个数据库？", options: ["Postgres", "SQLite"] },
    ];
    writeFileSync(
      rollout,
      [
        { type: "event_msg", payload: { type: "task_started" } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "ask me both" }] } },
        { type: "response_item", payload: { type: "function_call", name: "request_user_input_async", call_id: "q1", arguments: JSON.stringify({ questions }) } },
        { type: "response_item", payload: { type: "function_call_output", call_id: "q1", output: '{"accepted":true}' } },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n"),
    );
    const agent = { name: "", pane_id: PANE, agent: "codex", agent_status: "blocked", agent_session: { agent: "codex", kind: "path", value: rollout } };
    writeFileSync(join(box.dir, "agent.json"), JSON.stringify({ result: { agent }, id: "1" }));

    const { code, out } = await box.hook("codex");
    assert.equal(code, 0, out);
    assert.match(out, /^asked by message · .* · 2 questions, from the session$/m);
    assert.equal(box.showings(), 2, out);
    assert.match(box.shown(1), /用哪种语言？[\s\S]*^1\. Rust$[\s\S]*^2\. Go$/m);
    assert.match(box.shown(2), /用哪个数据库？[\s\S]*^1\. Postgres$[\s\S]*^2\. SQLite$/m);
    // The choice goes in as its words, with the second answer, as one message.
    assert.ok(box.calls().includes(`pane send-text ${PANE} \x1b[200~用哪种语言？ → Rust\n用哪个数据库？ → 都不用，换 MySQL 8\x1b[201~\n`), box.calls());
    assert.ok(box.typed().includes(`pane send-keys ${PANE} enter`));
    assert.equal(
      box.typed().some((line) => line === `pane send-keys ${PANE} 1`),
      false,
      "a digit is never typed at the question",
    );
    assert.match(out, /^panel noted · .* · question 1 of 2 has its answer$/m);
    assert.match(out, /^panel follows on · .* · question 2 of 2$/m);
    assert.match(out, /^panel sent · /m);
  } finally {
    box.cleanup();
  }
});
