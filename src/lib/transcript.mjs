import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { envFlag } from "./config.mjs";
import { blockedSnippet, dialogQuestion } from "./format.mjs";
import { extractAgentName, herdrJson } from "./herdr.mjs";
import { runHerdr, sleep } from "./paths.mjs";

// A done ping carries the agent's last answer, and the agent's own session
// record has that answer verbatim. Reading it off the screen instead meant
// guessing which lines were the answer and which were whatever the agent draws
// around it, and every new footer an agent grew put that footer into the ping.
//
// Getting from a pane to its session takes no setup from the user:
// - Claude Code keeps a record per running process, `~/.claude/sessions/<pid>.json`
//   with its `sessionId`, and Herdr names the pane's processes. Exact, and it
//   works for a session that was already running.
// - Codex keeps nothing per process (its terminal hands the session to a
//   background server), so it relies on Herdr's integration, which reports the
//   session on SessionStart via `pane.report_agent_session`; `ensureIntegrations`
//   installs it for the user.

// `agent get` / `pane get` carry it as
// `agent_session: { agent, kind: "id" | "path", source, value }`.
export function extractAgentSession(payload) {
  const roots = [payload?.result, payload?.result?.data, payload?.data, payload].filter(Boolean);
  for (const root of roots) {
    for (const candidate of [root.agent_session, root.agent?.agent_session, root.pane?.agent_session]) {
      if (
        candidate &&
        typeof candidate.agent === "string" &&
        (candidate.kind === "id" || candidate.kind === "path") &&
        typeof candidate.value === "string" &&
        candidate.value
      ) {
        return { agent: candidate.agent, kind: candidate.kind, value: candidate.value };
      }
    }
  }
  return undefined;
}

// The pane's process group leader first, then every foreground process: an
// agent started through a wrapper is not the group leader.
export function extractPanePids(payload) {
  const info = payload?.result?.process_info ?? payload?.process_info ?? payload?.result ?? {};
  const pids = [info.foreground_process_group_id, ...(info.foreground_processes ?? []).map((item) => item?.pid)];
  return [...new Set(pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 1))];
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

// `~/.claude/sessions/<pid>.json` is Claude Code's own record of what each
// running process is doing; `sessionId` follows a /clear or a resume. A
// one-shot `claude -p` a tool started in the pane is not the session the user
// is talking to, hence the interactive check.
export function claudeProcessSession(pids, env = process.env) {
  const dir = join(claudeHome(env), "sessions");
  for (const pid of pids) {
    const record = readJsonFile(join(dir, `${pid}.json`));
    if (
      record &&
      typeof record.sessionId === "string" &&
      /^[\w-]+$/.test(record.sessionId) &&
      (record.kind === undefined || record.kind === "interactive")
    ) {
      return { agent: "claude", kind: "id", value: record.sessionId };
    }
  }
  return undefined;
}

// The agent Herdr detected in the pane, or undefined.
export function paneAgentName(paneId, run = runHerdr) {
  for (const args of [
    ["agent", "get", paneId],
    ["pane", "get", paneId],
  ]) {
    const name = extractAgentName(herdrJson(args, run));
    if (name) {
      return name;
    }
  }
  return undefined;
}

// The session a pane runs: the one Herdr's integration reported, else, for
// Claude Code, the one its process record names.
export function paneSession(paneId, { run = runHerdr, env = process.env } = {}) {
  if (!paneId) {
    return undefined;
  }
  let agent;
  for (const args of [
    ["agent", "get", paneId],
    ["pane", "get", paneId],
  ]) {
    const payload = herdrJson(args, run);
    const session = extractAgentSession(payload);
    if (session) {
      return session;
    }
    agent ??= extractAgentName(payload);
  }
  if (agent === "claude") {
    const pids = extractPanePids(herdrJson(["pane", "process-info", "--pane", paneId], run));
    return claudeProcessSession(pids, env);
  }
  return undefined;
}

function claudeHome(env) {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
}

function codexHome(env) {
  return env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
}

function listDir(path) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

// Claude Code keeps `projects/<encoded cwd>/<session id>.jsonl`. Its hook
// reports the path too, but a pane can also arrive here with only the id.
function claudeSessionFile(id, env) {
  const projects = join(claudeHome(env), "projects");
  for (const project of listDir(projects)) {
    const path = join(projects, project, `${id}.jsonl`);
    if (existsSync(path)) {
      return path;
    }
  }
  return undefined;
}

// Codex keeps `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, and a forked
// session `rollout-<time>-<parent>_<id>.jsonl`. Its hook reports only the id.
// Newest dates first: the session a pane is running is almost always recent.
function codexSessionFile(id, env) {
  const sessions = join(codexHome(env), "sessions");
  const newestFirst = (path) => listDir(path).sort().reverse();
  const ending = new RegExp(`[-_]${id.replace(/[^\w-]/g, "")}\\.jsonl$`);
  for (const year of newestFirst(sessions)) {
    for (const month of newestFirst(join(sessions, year))) {
      for (const day of newestFirst(join(sessions, year, month))) {
        const hit = listDir(join(sessions, year, month, day)).find((name) => ending.test(name));
        if (hit) {
          return join(sessions, year, month, day, hit);
        }
      }
    }
  }
  return undefined;
}

export function sessionFile(session, env = process.env) {
  if (!session) {
    return undefined;
  }
  if (session.kind === "path") {
    return existsSync(session.value) ? session.value : undefined;
  }
  // An id is a file name component here; anything but a plain id is refused
  // rather than joined into a path.
  if (!/^[\w-]+$/.test(session.value)) {
    return undefined;
  }
  if (session.agent === "claude") {
    return claudeSessionFile(session.value, env);
  }
  if (session.agent === "codex") {
    return codexSessionFile(session.value, env);
  }
  return undefined;
}

// The agents that need Herdr's integration to tie a pane to its session and
// do not have it. Only Codex does: Claude Code keeps its own per-process
// record. An agent whose config directory does not exist is not in use here,
// and Herdr's install needs that directory anyway. Any status but current or
// installed (missing, outdated) counts as missing.
export function missingIntegrations({ run = runHerdr, env = process.env } = {}) {
  const result = run(["integration", "status"]);
  if (result?.error || result?.status !== 0 || !result?.stdout) {
    return [];
  }
  const homes = { codex: codexHome(env) };
  const lines = result.stdout.split("\n");
  return Object.entries(homes)
    .filter(([agent, home]) => {
      const line = lines.find((item) => item.startsWith(`${agent}:`));
      return Boolean(line) && !/:\s*(?:current|installed)\b/.test(line) && existsSync(home);
    })
    .map(([agent]) => agent);
}

// Installs what `missingIntegrations` names, so no user has to. It is Herdr's
// own integration, the one Herdr's docs recommend anyway; it writes a hook into
// the agent's config. `INSTALL_AGENT_INTEGRATION=0` leaves agent configs alone,
// and done pings for those panes are then read off the screen. Returns the
// agents installed and the ones that failed.
export function ensureIntegrations({
  run = runHerdr,
  env = process.env,
  enabled = envFlag("INSTALL_AGENT_INTEGRATION", true),
} = {}) {
  const outcome = { installed: [], failed: [] };
  if (!enabled) {
    return outcome;
  }
  for (const agent of missingIntegrations({ run, env })) {
    const result = run(["integration", "install", agent]);
    if (!result?.error && result?.status === 0) {
      outcome.installed.push(agent);
    } else {
      const detail = result?.stderr?.trim() || result?.error?.message || `exit ${result?.status}`;
      outcome.failed.push({ agent, detail });
    }
  }
  return outcome;
}

// Session files grow for as long as the session lives; the last turn is at
// the end, so only the end is read.
const TAIL_BYTES = 4 * 1024 * 1024;

export function readSessionTail(path, maxBytes = TAIL_BYTES) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.toString("utf8");
    if (start > 0) {
      // The first line was cut mid-record; drop it.
      text = text.slice(text.indexOf("\n") + 1);
    }
    return text
      .split("\n")
      .map((line) => {
        try {
          return line.trim() ? JSON.parse(line) : undefined;
        } catch {
          return undefined;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

// Codex closes every turn with a `task_complete` event that carries the turn's
// final message. A `task_started` after the last of them means the turn the
// done event is about has not reached the file yet.
export function codexLastAnswer(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    const type = records[i]?.type === "event_msg" ? records[i].payload?.type : undefined;
    if (type === "task_started") {
      return undefined;
    }
    if (type === "task_complete") {
      const text = records[i].payload.last_agent_message;
      return typeof text === "string" && text.trim() ? text.trim() : undefined;
    }
  }
  return undefined;
}

// Claude Code writes each content block as its own record, and every block of
// the message that ends a turn carries `stop_reason: "end_turn"`. The turn is
// written once the last conversation record is one of those; its answer is the
// text in that trailing run — narration before a tool call ends in
// `tool_use` and stays out. Subagent records (`isSidechain`) are not the turn.
export function claudeLastAnswer(records) {
  const chat = records.filter(
    (record) => (record.type === "assistant" || record.type === "user") && !record.isSidechain,
  );
  const parts = [];
  for (let i = chat.length - 1; i >= 0; i--) {
    const record = chat[i];
    if (record.type !== "assistant" || record.message?.stop_reason !== "end_turn") {
      break;
    }
    const blocks = Array.isArray(record.message?.content) ? record.message.content : [];
    const text = blocks
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (text) {
      parts.unshift(text);
    }
  }
  return parts.length ? parts.join("\n\n") : undefined;
}

export function lastAnswer(agent, records) {
  if (agent === "codex") {
    return codexLastAnswer(records);
  }
  if (agent === "claude") {
    return claudeLastAnswer(records);
  }
  return undefined;
}

// A message channel takes a few thousand characters comfortably. An answer is
// read from the top, so a long one keeps its beginning.
const ANSWER_LIMIT = 3200;

export function capAnswer(text, limit = ANSWER_LIMIT) {
  return text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}\n…`;
}

// The pane's last answer from its session record, or undefined when the pane
// has no session to find, the file cannot be found, or the turn never
// reaches the file in time — the caller then reads the screen as before. The
// done event can land a moment before the agent has written the turn out, so
// an unfinished file is read again a few times.
export async function sessionAnswer(
  paneId,
  { run = runHerdr, env = process.env, attempts = 6, delayMs = 500, wait = sleep } = {},
) {
  const session = paneSession(paneId, { run, env });
  const path = sessionFile(session, env);
  if (!path) {
    return undefined;
  }
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      await wait(delayMs);
    }
    const answer = lastAnswer(session.agent, readSessionTail(path));
    if (answer) {
      return capAnswer(answer);
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Done: the answer to one chat message.
//
// A message sent in from the chat starts a turn of its own, and the answer the
// user is waiting for is that turn's, not whichever turn happened to end at
// the next done. Those are often different: a main session that watches its
// orchestrators with Monitor is woken by their events, and when one arrives as
// the chat's turn ends, Claude Code goes straight on into the next turn with no
// done in between (a real one: "[飞书] 进度怎么样" was answered with a progress
// summary, then a task-notification turn answered "orch-oncall is waiting…",
// and the ping carried that). So the turn is found in the session record by the
// message itself.

function blockTexts(content) {
  if (typeof content === "string") {
    return [content];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  return content
    .filter((block) => block && typeof block.text === "string" && (block.type === "text" || block.type === "input_text"))
    .map((block) => block.text);
}

function squashSpace(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

// Did this record's text come from the message that was typed in? Compared
// with the whitespace collapsed, on the first 200 characters, so a long paste
// still matches however the agent stored its tail.
function carries(texts, sent) {
  const needle = squashSpace(sent).slice(0, 200);
  return Boolean(needle) && texts.some((text) => squashSpace(text).includes(needle));
}

function recordTime(record) {
  const ms = Date.parse(record?.timestamp ?? "");
  return Number.isFinite(ms) ? ms : undefined;
}

// A record written before the message was typed cannot be it. The agent
// writes the record after it took the text, on the same clock, so only a
// little slack is needed; more would let an identical message sent seconds
// earlier claim the answer.
function notBefore(record, after) {
  const at = recordTime(record);
  return after === undefined || at === undefined || at >= after - 2000;
}

// Input that starts a turn, from anyone: the user at the terminal, a queued
// message, a Monitor or background task notification. Not a tool's result,
// and not the reminders Claude Code tucks into a user record of its own.
function claudeUserInput(record) {
  if (record.type !== "user" || record.isSidechain || record.isMeta) {
    return false;
  }
  return blockTexts(record.message?.content).some((text) => text.trim() && !text.trimStart().startsWith("<system-reminder>"));
}

function claudeText(record) {
  return blockTexts(record.message?.content).join("\n").trim();
}

// { state: "answered", answer } | { state: "open" } | { state: "missing" } |
// { state: "empty" }. Claude Code: the user record that carries `text` (the
// first one written after `after`), then the conversation up to the next
// input that starts a turn. With that next input already there, the answer is
// the last text written before it, preferring the text that ended a turn. With
// nothing after it yet, the turn is over only once it ends on `end_turn` text.
export function claudeChatAnswer(records, { text, after } = {}) {
  const chat = records.filter((record) => (record.type === "assistant" || record.type === "user") && !record.isSidechain);
  const start = chat.findIndex(
    (record) => record.type === "user" && notBefore(record, after) && carries(blockTexts(record.message?.content), text),
  );
  if (start < 0) {
    return { state: "missing" };
  }
  let end = chat.length;
  for (let i = start + 1; i < chat.length; i++) {
    if (claudeUserInput(chat[i])) {
      end = i;
      break;
    }
  }
  const turn = chat.slice(start + 1, end);
  const ended = claudeLastAnswer(turn);
  if (ended) {
    return { state: "answered", answer: capAnswer(ended) };
  }
  if (end === chat.length) {
    return { state: "open" };
  }
  // Cut short by the next input before any text ended a turn: what it last
  // said is still the closest thing to an answer there is.
  for (let i = turn.length - 1; i >= 0; i--) {
    if (turn[i].type === "assistant") {
      const said = claudeText(turn[i]);
      if (said) {
        return { state: "answered", answer: capAnswer(said) };
      }
    }
  }
  return { state: "empty" };
}

// Codex: the user message that carries `text`, then the task it belongs to,
// which is the one the next `task_complete` closes. A message that came in
// while a task was running joins that task (measured on Codex 0.166: the task
// already under way was answered as one), and the same rule finds it. A new
// `task_started` first means the task ended without completing.
export function codexChatAnswer(records, { text, after } = {}) {
  const start = records.findIndex((record) => {
    const userText = codexUserMessageText(record);
    if (!codexUserMessage(record, userText) || !notBefore(record, after)) {
      return false;
    }
    return carries([userText], text);
  });
  if (start < 0) {
    return { state: "missing" };
  }
  for (let i = start + 1; i < records.length; i++) {
    const type = records[i]?.type === "event_msg" ? records[i].payload?.type : undefined;
    if (type === "task_complete") {
      const answer = records[i].payload.last_agent_message;
      return typeof answer === "string" && answer.trim() ? { state: "answered", answer: capAnswer(answer.trim()) } : { state: "empty" };
    }
    if (type === "task_started" || type === "turn_aborted") {
      return { state: "empty" };
    }
  }
  return { state: "open" };
}

export function chatAnswer(agent, records, options) {
  if (agent === "codex") {
    return codexChatAnswer(records, options);
  }
  if (agent === "claude") {
    return claudeChatAnswer(records, options);
  }
  return { state: "missing" };
}

// The answers to the chat messages still waiting for one, from the pane's
// session record: [{ id, state, answer? }], or { noSession: true } when the
// pane's session cannot be found at all. A done event can land a moment
// before the turn is written, so a turn still open is read again a few times.
export async function sessionChatAnswers(
  paneId,
  pending,
  { run = runHerdr, env = process.env, attempts = 6, delayMs = 500, wait = sleep } = {},
) {
  const session = paneSession(paneId, { run, env });
  const path = sessionFile(session, env);
  if (!path) {
    return { noSession: true, answers: [] };
  }
  let answers = [];
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      await wait(delayMs);
    }
    const records = readSessionTail(path);
    answers = pending.map((item) => ({ id: item.id, ...chatAnswer(session.agent, records, { text: item.text, after: item.deliveredAt }) }));
    if (!answers.some((answer) => answer.state === "open")) {
      break;
    }
  }
  return { noSession: false, answers };
}

// ---------------------------------------------------------------------------
// Blocked: what the dialog is about.
//
// A permission dialog is about a tool call the agent has already made: the
// call is written to the session the moment the model emits it, and its result
// only once the user has answered (a Claude Bash call approved from Feishu was
// recorded at 03:11:41 and answered at 03:13:00). So the open call is the
// dialog's subject, verbatim — the whole command rather than what fit on the
// screen. The screen still decides everything that is pressed: whether a
// dialog is up, its choices, the fingerprint. And the text is only used when a
// piece of the call is actually on screen, since a turn can have several calls
// open and the dialog asks about one of them.

// Claude Code: the tool calls in the current turn with no tool_result yet. A
// turn that ended (`end_turn` last) has none; a user prompt is where the turn
// began. In the main transcript a subagent's records (`isSidechain`) are not
// the turn; a subagent's own transcript is nothing but them, so `sidechain`
// keeps them.
export function claudePendingCalls(records, { sidechain = false } = {}) {
  const chat = records.filter(
    (record) => (record.type === "assistant" || record.type === "user") && (sidechain || !record.isSidechain),
  );
  const last = chat.at(-1);
  if (last?.type === "assistant" && last.message?.stop_reason === "end_turn") {
    return [];
  }
  const answered = new Set();
  const calls = [];
  for (let i = chat.length - 1; i >= 0; i--) {
    const blocks = Array.isArray(chat[i].message?.content) ? chat[i].message.content : [];
    if (chat[i].type === "user") {
      const results = blocks.filter((block) => block?.type === "tool_result");
      if (!results.length) {
        break;
      }
      for (const block of results) {
        answered.add(block.tool_use_id);
      }
      continue;
    }
    const open = blocks.filter((block) => block?.type === "tool_use" && !answered.has(block.id));
    calls.unshift(...open.map((block) => ({ id: block.id, name: block.name, input: block.input ?? {} })));
  }
  return calls;
}

// Codex's request_user_input_async (0.173.0) asks without waiting: the call
// gets `{"accepted":true}` in the same second and the turn goes on, with the
// question folded into two lines above the prompt box. Its answer arrives
// later as a user message: the folded-out question's own reply
// (`<send_user_message_question_reply>`, every question of the call written
// together) or whatever is sent from the prompt box. So this one call is open
// until the user's next message, not until its output (codexAskedCalls).
const CODEX_ASKS_BY_MESSAGE = "request_user_input_async";
// Drover's wake-up messages are recorded by Codex as user messages even though
// nobody answered the question. Match only the two generated forms. A bare
// `[看板]` prefix stays a real board action such as 收尾 or 全部收尾.
const BOARD_ATTACH_MESSAGE = "[看板] 接上";
const BOARD_TRACKING_PREFIX = '[看板] 追踪事件（不是用户的话，按"追踪与转达"逐行处理）：';

function codexUserMessageText(record) {
  const payload = record?.payload ?? {};
  if (record?.type === "response_item" && payload.type === "message" && payload.role === "user") {
    return blockTexts(payload.content).join("");
  }
  if (record?.type === "event_msg" && payload.type === "user_message") {
    return typeof payload.message === "string" ? payload.message : "";
  }
  return undefined;
}

function isBoardAutomationMessage(text) {
  const message = String(text ?? "");
  if (message === BOARD_ATTACH_MESSAGE) {
    return true;
  }
  if (!message.startsWith(BOARD_TRACKING_PREFIX)) {
    return false;
  }
  const events = message.slice(BOARD_TRACKING_PREFIX.length).split("；");
  return events.every((event) => /^EVENT .+ @\d{2}:\d{2}:\d{2}$/.test(event));
}

function codexUserMessage(record, text) {
  const messageText = typeof text === "string" ? text : codexUserMessageText(record);
  return messageText !== undefined && !isBoardAutomationMessage(messageText);
}

function codexCallInput(payload) {
  if (payload.type !== "function_call") {
    return { text: String(payload.input ?? "") };
  }
  try {
    return JSON.parse(payload.arguments);
  } catch {
    return {};
  }
}

// Codex: the calls since the turn started (`task_started`) with no output
// carrying their call_id. A `task_complete` or a `turn_aborted` after the last
// start means the turn is over and nothing is open. A question asked by
// message is never one of them: its output says nothing about its answer.
export function codexPendingCalls(records) {
  const answered = new Set();
  const calls = [];
  for (let i = records.length - 1; i >= 0; i--) {
    const { type } = records[i] ?? {};
    const payload = records[i]?.payload ?? {};
    if (type === "event_msg" && (payload.type === "task_complete" || payload.type === "turn_aborted")) {
      return [];
    }
    if (type === "event_msg" && payload.type === "task_started") {
      break;
    }
    if (type !== "response_item") {
      continue;
    }
    if (/_output$/.test(payload.type ?? "") && payload.call_id) {
      answered.add(payload.call_id);
    } else if ((payload.type === "function_call" || payload.type === "custom_tool_call") && payload.name !== CODEX_ASKS_BY_MESSAGE) {
      if (!answered.has(payload.call_id)) {
        calls.unshift({ id: payload.call_id, name: payload.name, input: codexCallInput(payload) });
      }
    }
  }
  return calls;
}

// Codex: the questions asked by message that no user message has followed,
// oldest first, marked `waits: "message"`. Nothing else closes one. The turn
// ending does not: a main session that puts its watching in the background
// asks and ends the turn at once, the question is off the screen a second
// later, and the answer is as wanted as before. So this does not stop at the
// turn's edges, only at the last thing the user said.
export function codexAskedCalls(records) {
  const calls = [];
  for (let i = records.length - 1; i >= 0; i--) {
    if (codexUserMessage(records[i])) {
      break;
    }
    const payload = records[i]?.payload ?? {};
    if (records[i]?.type === "response_item" && payload.type === "function_call" && payload.name === CODEX_ASKS_BY_MESSAGE) {
      calls.unshift({ id: payload.call_id, name: payload.name, input: codexCallInput(payload), waits: "message" });
    }
  }
  return calls;
}

const SHOWN_LINES = 12;

function firstLines(text, count = SHOWN_LINES) {
  const lines = String(text ?? "").replace(/\s+$/, "").split("\n");
  return lines.length <= count ? lines.join("\n") : `${lines.slice(0, count).join("\n")}\n… (${lines.length - count} more lines)`;
}

function firstLine(text) {
  return String(text ?? "").trim().split("\n")[0];
}

function prefixed(text, mark) {
  return firstLines(text)
    .split("\n")
    .map((line) => `${mark} ${line}`)
    .join("\n");
}

function heading(name, detail) {
  return detail ? `${name} · ${detail}` : name;
}

function commandText(value) {
  return Array.isArray(value) ? value.join(" ") : String(value ?? "");
}

// One open call as the person approving it should read it, each with the
// piece of it (`witness`) that must be on screen for the dialog to be about
// it. A call that asks several questions gives one candidate per question. A
// call with nothing worth showing gives none, and the screen is used instead —
// Codex's code-mode `exec` among them: its input is code that calls a shell,
// and the command being approved is somewhere inside it.
export function describeCall(agent, call) {
  const input = call?.input ?? {};
  const name = String(call?.name ?? "");
  if (agent === "claude") {
    switch (name) {
      case "Bash":
        return [{ text: `${heading("Bash", input.description)}\n${firstLines(input.command)}`, witness: firstLine(input.command) }];
      case "Edit":
        return [
          {
            text: `${heading("Edit", input.file_path)}\n${prefixed(input.old_string, "-")}\n${prefixed(input.new_string, "+")}`,
            witness: basename(String(input.file_path ?? "")),
          },
        ];
      case "MultiEdit":
        return [
          {
            text: [
              heading("Edit", input.file_path),
              ...(input.edits ?? []).map((edit) => `${prefixed(edit.old_string, "-")}\n${prefixed(edit.new_string, "+")}`),
            ].join("\n"),
            witness: basename(String(input.file_path ?? "")),
          },
        ];
      case "Write":
        return [{ text: `${heading("Write", input.file_path)}\n${firstLines(input.content)}`, witness: basename(String(input.file_path ?? "")) }];
      case "NotebookEdit":
        return [
          { text: `${heading("NotebookEdit", input.notebook_path)}\n${firstLines(input.new_source)}`, witness: basename(String(input.notebook_path ?? "")) },
        ];
      case "Read":
        return [{ text: heading("Read", input.file_path), witness: basename(String(input.file_path ?? "")) }];
      case "WebFetch": {
        let host = "";
        try {
          host = new URL(input.url).host;
        } catch {
          host = String(input.url ?? "");
        }
        return [{ text: [heading("WebFetch", input.url), input.prompt].filter(Boolean).join("\n"), witness: host }];
      }
      case "WebSearch":
        return [{ text: heading("WebSearch", input.query), witness: input.query }];
      case "AskUserQuestion":
        return (input.questions ?? []).map((question) => ({
          text: [
            question.question,
            "",
            ...(question.options ?? []).map(
              (option, index) => `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`,
            ),
          ].join("\n"),
          witness: question.question,
          asks: true,
        }));
      case "ExitPlanMode":
        return [{ text: `Plan\n${firstLines(input.plan, 40)}`, witness: String(input.plan ?? "").split("\n").find((line) => line.trim()) }];
      default:
        // An MCP tool: its name says what it is, its input what it does. Any
        // other tool is not shown: a bare name is too weak a witness — the
        // `Agent` call that started a subagent stays open while it runs, and
        // "agent" is on the screen of every dialog that subagent raises.
        return name.startsWith("mcp__")
          ? [{ text: `${name}\n${firstLines(JSON.stringify(input, null, 2))}`, witness: name.split("__").at(-1) }]
          : [];
    }
  }
  if (agent === "codex") {
    if (["exec_command", "shell", "local_shell", "container.exec"].includes(name)) {
      const command = commandText(input.cmd ?? input.command);
      return [
        {
          text: [heading("Run", input.justification), firstLines(command), input.workdir ? `in ${input.workdir}` : ""]
            .filter(Boolean)
            .join("\n"),
          witness: firstLine(command),
        },
      ];
    }
    if (name === "apply_patch") {
      const patch = String(input.text ?? input.input ?? "");
      const file = patch.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/m)?.[1] ?? "";
      return [{ text: `Patch\n${firstLines(patch, 30)}`, witness: basename(file.trim()) }];
    }
    if (name === CODEX_ASKS_BY_MESSAGE) {
      return (input.questions ?? []).map((question) => ({ text: questionText(question.title, question.options ?? []), witness: question.title, asks: true }));
    }
  }
  return [];
}

// Text compared with every space, line break, Markdown mark and box-drawing
// character removed: the terminal wraps a long command wherever the width
// runs out, Claude Code draws a `│` gutter down a quoted command, and headings
// and emphasis render without their marks.
function squash(text) {
  return String(text ?? "")
    .replace(/[\s`*_#>…─-╿]+/g, "")
    .toLowerCase();
}

// The open call this screen's dialog is about, described, with the call's own
// `id` and `name`; or undefined. A witness has to be long enough to mean
// something; only its start is compared, since the screen may cut a long line
// short. The dialog itself is searched first and the whole screen after: with
// two calls open, the transcript above the dialog can show the other one's
// command too. `by` names the subagent whose transcript `records` is, as the
// dialog itself does ("Bash command · from the code-writer agent").
export function pendingDialog(agent, records, screen, { by, sidechain = false } = {}) {
  // A question asked by message draws no dialog (askedQuestion is where it is
  // looked up) and is not among these calls: an approval that comes up under
  // it, with the question's title still in the transcript above, is not about
  // that call.
  const calls = agent === "claude" ? claudePendingCalls(records, { sidechain }) : agent === "codex" ? codexPendingCalls(records) : [];
  for (const where of [squash(blockedSnippet(screen)), squash(screen)]) {
    for (const call of calls) {
      for (const candidate of describeCall(agent, call)) {
        const witness = squash(candidate.witness).slice(0, 40);
        if (witness.length >= 4 && where.includes(witness)) {
          const found = { ...candidate, call: { id: call.id, name: call.name } };
          return by ? { ...found, text: found.text.replace(/^[^\n]*/, (head) => `${head} · from the ${by} agent`) } : found;
        }
      }
    }
  }
  return undefined;
}

// A subagent's calls are not in the session's transcript but in its own,
// `<session>/subagents/agent-<id>.jsonl`, named by the `.meta.json` beside it.
// A dialog a subagent raises is about a call it just made, so only the most
// recently written few are read, and only their ends.
const SUBAGENT_FILES = 8;
const SUBAGENT_TAIL_BYTES = 1024 * 1024;

export function claudeSubagentFiles(sessionPath, limit = SUBAGENT_FILES) {
  const dir = join(String(sessionPath).replace(/\.jsonl$/, ""), "subagents");
  return listDir(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => {
      const path = join(dir, name);
      let mtime = 0;
      try {
        mtime = statSync(path).mtimeMs;
      } catch {
        mtime = 0;
      }
      return { path, mtime, agentType: readJsonFile(path.replace(/\.jsonl$/, ".meta.json"))?.agentType };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
}

// The dialog on screen as the pane's session has it: `body`, the call it is
// about, then the question the dialog asks in words; and `call`, which call
// that is ({ agent, file, id, name, asks, sidechain }), the identity the reply
// path checks before pressing anything. Undefined when the session cannot be
// found or none of its open calls is the one on screen — the caller then
// reads the body off the screen as before, and has no identity to go by.
export function sessionDialog(paneId, screen, { run = runHerdr, env = process.env } = {}) {
  const session = paneSession(paneId, { run, env });
  const path = sessionFile(session, env);
  if (!path) {
    return undefined;
  }
  let found = pendingDialog(session.agent, readSessionTail(path), screen);
  let file = path;
  let sidechain = false;
  if (!found && session.agent === "claude") {
    for (const subagent of claudeSubagentFiles(path)) {
      found = pendingDialog("claude", readSessionTail(subagent.path, SUBAGENT_TAIL_BYTES), screen, {
        by: subagent.agentType || "sub",
        sidechain: true,
      });
      if (found) {
        file = subagent.path;
        sidechain = true;
        break;
      }
    }
  }
  if (!found) {
    return undefined;
  }
  const question = found.asks ? "" : dialogQuestion(screen);
  const call = found.call?.id
    ? { agent: session.agent, file, id: found.call.id, name: found.call.name, asks: Boolean(found.asks), sidechain }
    : undefined;
  return { body: capAnswer(question ? `${found.text}\n\n${question}` : found.text), call };
}

// The body of a blocked ping from the pane's session (see sessionDialog).
export function sessionDialogBody(paneId, screen, options) {
  return sessionDialog(paneId, screen, options)?.body;
}

// The question a Codex pane asked by message and has no answer to yet (see
// CODEX_ASKS_BY_MESSAGE): `call`, the identity a reply is checked against, and
// `questions`, each with its `title`, its `options` (none for a question that
// takes only free text) and the `text` a ping shows for it. Undefined when the
// pane is not Codex, its session cannot be found, or nothing is asked. The
// screen has no part in it: folded up, the question is two lines that name
// neither the question nor its choices, and once the turn ends it is not on
// the screen at all. Nor has herdr's status: the question waits for as long
// as no user message has followed it (codexAskedCalls).
export function askedQuestion(paneId, { run = runHerdr, env = process.env } = {}) {
  const session = paneSession(paneId, { run, env });
  if (session?.agent !== "codex") {
    return undefined;
  }
  const file = sessionFile(session, env);
  const open = file ? codexAskedCalls(readSessionTail(file))[0] : undefined;
  const asked = Array.isArray(open?.input?.questions) ? open.input.questions : [];
  if (!asked.length) {
    return undefined;
  }
  const texts = describeCall("codex", open);
  return {
    call: { agent: "codex", file, id: open.id, name: open.name, asks: true, sidechain: false, waits: open.waits },
    questions: asked.map((question, index) => askedItem(question, texts[index].text)),
  };
}

function askedItem(question, text) {
  return {
    title: String(question?.title ?? ""),
    options: (Array.isArray(question?.options) ? question.options : []).map(String),
    text,
  };
}

// A question as a ping shows it: its title, and its choices numbered under it
// when it has any. A question may come with none, and then it is its title.
function questionText(title, options) {
  const choices = options.map((option, index) => `${index + 1}. ${option}`);
  return (choices.length ? [title, "", ...choices] : [title]).join("\n");
}

// What a ping shows for question `item` of a question asked by message
// (`questions` as askedQuestion gives them), and the buttons under it: one per
// choice, numbered as the ping lists them. A button's number is what a tap
// sends back to this plugin, never a key for the pane: the choice goes in as
// its own words.
export function askedPing(questions, item = 0) {
  const question = questions[item];
  return {
    body: questionText(question.title, question.options),
    options: question.options.slice(0, 9).map((option, index) => ({ key: String(index + 1), send: String(index + 1), label: option.slice(0, 96) })),
  };
}

// Whether a call a ping was about is still waiting: "open" (no result yet, so
// whatever dialog it raised has not been answered), "answered" (it has a
// result: approved and run, or refused), or "unknown" (the record cannot be
// read, or no longer holds the call), when the caller falls back to the
// screen. Claude Code writes the call when the model emits it and its result
// only once the dialog is answered and the tool has run; Codex the same with
// its call_id and a `*_output`.
//
// A question Codex asked by message (`waits: "message"`) has its output at
// once, and its answer is whatever the user says next: it is answered by the
// first user message after it, and by nothing else. The turn ending does not
// answer it. Codex takes the question off the screen then, and the tool's
// contract is still that the reply arrives as a new message, so its ping can
// be answered for as long as no message has followed.
export function callState(call) {
  if (!call?.file || !call?.id) {
    return "unknown";
  }
  const records = readSessionTail(call.file, call.sidechain ? SUBAGENT_TAIL_BYTES : TAIL_BYTES);
  if (call.waits) {
    return askedCallState(call, records);
  }
  return call.agent === "codex" ? codexCallState(call, records) : claudeCallState(call, records);
}

// A question asked by message: answered by the first user message after its
// call, and by nothing else.
function askedCallState(call, records) {
  const at = records.findIndex((record) => record?.type === "response_item" && record.payload?.type === "function_call" && record.payload.call_id === call.id);
  if (at < 0) {
    return "unknown";
  }
  return records.slice(at + 1).some((record) => codexUserMessage(record)) ? "answered" : "open";
}

function codexCallState(call, records) {
  let seen = false;
  for (const record of records) {
    const payload = record?.type === "response_item" ? record.payload ?? {} : {};
    if (payload.call_id !== call.id) {
      continue;
    }
    if (/_output$/.test(payload.type ?? "")) {
      return "answered";
    }
    seen = true;
  }
  return seen ? "open" : "unknown";
}

function contentBlocks(record) {
  const content = record?.message?.content;
  return Array.isArray(content) ? content : [];
}

function claudeCallState(call, records) {
  const blocks = records.flatMap(contentBlocks);
  if (blocks.some((block) => block?.type === "tool_result" && block.tool_use_id === call.id)) {
    return "answered";
  }
  return blocks.some((block) => block?.type === "tool_use" && block.id === call.id) ? "open" : "unknown";
}
