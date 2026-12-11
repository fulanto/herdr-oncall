import { runHerdr, sleep } from "./paths.mjs";

// The JSON a herdr command printed, or nothing when it failed, printed
// nothing, or printed something that is not JSON.
export function herdrOutput(result) {
  if (result?.error || result?.status !== 0 || !result?.stdout?.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

export function herdrJson(args, run = runHerdr) {
  return herdrOutput(run(args));
}

// Whether a failed herdr call failed because there is no herdr to talk to:
// the CLI could not be run at all, or it found nobody listening on its socket
// (herdr src/cli.rs turns a NotFound or ConnectionRefused connect error into a
// `server_not_running` error, printed as JSON on stderr). Every other failure
// came from a server that is there: one mid-restart, one speaking another
// protocol version after an upgrade, one that printed something unexpected.
export function herdrUnreachable(result) {
  if (result?.error) {
    return true;
  }
  return `${result?.stderr ?? ""} ${result?.stdout ?? ""}`.includes("server_not_running");
}

export function extractAgentStatus(payload) {
  const roots = [payload?.result, payload?.result?.data, payload?.data, payload].filter(Boolean);
  for (const root of roots) {
    const candidates = [
      root.agent_status,
      root.agent?.state,
      root.agent?.status,
      root.pane?.agent_status,
      root.pane?.agent?.state,
      root.status,
    ];
    for (const value of candidates) {
      if (typeof value === "string" && value.trim()) {
        return value.trim().toLowerCase();
      }
    }
  }
  return undefined;
}

export function currentPaneStatus(paneId, run = runHerdr) {
  if (!paneId) {
    return undefined;
  }
  const result = run(["pane", "get", paneId]);
  if (result.error || result.status !== 0 || !result.stdout?.trim()) {
    return undefined;
  }
  try {
    return extractAgentStatus(JSON.parse(result.stdout));
  } catch {
    return undefined;
  }
}

export function stillBlocked(paneId, run = runHerdr) {
  const status = currentPaneStatus(paneId, run);
  if (!status) {
    return true;
  }
  return status === "blocked";
}

// Which agent Herdr detected in the pane ("claude", "codex", …).
export function extractAgentName(payload) {
  const roots = [payload?.result, payload?.result?.data, payload?.data, payload].filter(Boolean);
  for (const root of roots) {
    for (const value of [root.agent?.agent, root.pane?.agent, typeof root.agent === "string" ? root.agent : undefined]) {
      if (typeof value === "string" && value) {
        return value;
      }
    }
  }
  return undefined;
}

// The pane `pane get` described, at whichever nesting this herdr puts it.
function describedPane(payload) {
  const roots = [payload?.result, payload?.result?.data, payload?.data, payload].filter(Boolean);
  for (const root of roots) {
    for (const candidate of [root.pane, root]) {
      if (typeof candidate?.pane_id === "string") {
        return candidate;
      }
    }
  }
  return undefined;
}

// Whether an agent occupies the pane: true, false, or undefined when herdr
// could not say. herdr 0.9.5 names the pane's agent in `agent`, and describes
// a pane whose agent exited or was released with no `agent` and
// `agent_status: "unknown"`. Both are looked at, and only the two together
// mean none. A lifecycle status (idle, working, blocked, done) is only ever an
// agent's, so a pane that has one but no `agent` still holds one: whether
// herdr before 0.9.5 named the agent was not checked, and on one that did not,
// reading `agent` alone would have dropped every escalation. And `unknown`
// alone is no witness, since herdr also says it of an agent it cannot
// classify. A failed call, or an answer that describes no pane, is not "none".
export function paneHasAgent(paneId, run = runHerdr) {
  const payload = herdrJson(["pane", "get", paneId], run);
  if (!describedPane(payload)) {
    return undefined;
  }
  if (extractAgentName(payload)) {
    return true;
  }
  const status = extractAgentStatus(payload);
  return Boolean(status) && status !== "unknown";
}

// Herdr 0.9.0 lets an integration own an agent's lifecycle (Pi, OMP, Kimi Code,
// OpenCode, Kilo, MastraCode): the state comes from a hook, not from screen
// text, and `screen_detection_skipped` says so. Undefined on older Herdr or
// when the call fails — the caller must not read that as false.
export function extractDetectionSkipped(payload) {
  const roots = [payload?.result, payload?.result?.data, payload?.data, payload].filter(Boolean);
  for (const root of roots) {
    const candidates = [
      root.screen_detection_skipped,
      root.agent?.screen_detection_skipped,
      root.pane?.screen_detection_skipped,
      root.pane?.agent?.screen_detection_skipped,
    ];
    for (const value of candidates) {
      if (typeof value === "boolean") {
        return value;
      }
    }
  }
  return undefined;
}

function agentListEntry(payload, paneId) {
  const roots = [payload?.result, payload?.result?.data, payload?.data, payload].filter(Boolean);
  for (const root of roots) {
    const lists = [root, root.agents, root.items, root.list];
    for (const list of lists) {
      if (!Array.isArray(list)) {
        continue;
      }
      const hit = list.find(
        (item) => String(item?.pane_id ?? item?.paneId ?? "") === String(paneId),
      );
      if (hit) {
        return hit;
      }
    }
  }
  return undefined;
}

export function agentDetectionSkipped(paneId, run = runHerdr) {
  if (!paneId) {
    return undefined;
  }
  const attempts = [
    { args: ["agent", "get", paneId, "--json"] },
    { args: ["agent", "get", paneId] },
    { args: ["agent", "list", "--json"], fromList: true },
    { args: ["agent", "list"], fromList: true },
  ];
  for (const attempt of attempts) {
    const result = run(attempt.args);
    if (result?.error || result?.status !== 0 || !result?.stdout?.trim()) {
      continue;
    }
    let payload;
    try {
      payload = JSON.parse(result.stdout);
    } catch {
      continue;
    }
    const value = attempt.fromList
      ? extractDetectionSkipped(agentListEntry(payload, paneId))
      : extractDetectionSkipped(payload);
    if (typeof value === "boolean") {
      return value;
    }
  }
  return undefined;
}

// Is this pane really waiting on a human? The screen is the primary witness,
// but an agent whose lifecycle a hook owns can be genuinely blocked with no
// menu drawn at all, and then Herdr's own status is the only witness there is.
// So can Codex after a question it asked by message (`asked`: its session has
// one that no user message has followed, see askedQuestion). It draws no
// dialog, and herdr's status is no witness for it either way: herdr calls the
// pane blocked while the turn goes on and done once it ends, with the question
// off the screen and still unanswered. The session alone says it waits.
// Pure so the hook's decision is testable without spawning anything.
export function decideBlockedReal({
  screenReadable = true,
  screenLive,
  detectionSkipped,
  stillBlocked: blocked,
  asked = false,
}) {
  if (!screenReadable) {
    // After a few seconds of retries a blank pane is a redraw or a dead pane,
    // never a question — and Herdr's own `blocked` can outlive either. An empty
    // panel and an empty ping are useless, so a blank screen is never evidence.
    return false;
  }
  if (screenLive) {
    return "screen";
  }
  if (detectionSkipped === true && blocked) {
    return "hook-authoritative";
  }
  if (asked) {
    return "asked";
  }
  return false;
}

export function extractPaneFocused(payload) {
  const roots = [payload?.result?.pane, payload?.result, payload?.pane, payload].filter(Boolean);
  for (const root of roots) {
    if (typeof root.focused === "boolean") {
      return root.focused;
    }
  }
  return undefined;
}

// True when this pane is the focused pane of the focused workspace in Herdr.
// Undefined when Herdr could not tell us.
export function paneFocused(paneId) {
  if (!paneId) {
    return undefined;
  }
  const result = runHerdr(["pane", "get", paneId]);
  if (result.error || result.status !== 0 || !result.stdout?.trim()) {
    return undefined;
  }
  try {
    return extractPaneFocused(JSON.parse(result.stdout));
  } catch {
    return undefined;
  }
}

export function extractReadText(payload) {
  if (typeof payload === "string") {
    return payload;
  }
  const nested =
    payload?.result?.read?.text ?? payload?.read?.text ?? payload?.result?.data?.read?.text;
  if (typeof nested === "string" && nested.trim()) {
    return nested;
  }
  const roots = [payload?.result, payload?.result?.data, payload].filter(Boolean);
  for (const root of roots) {
    if (typeof root === "string") {
      return root;
    }
    for (const key of ["content", "text", "output", "screen", "value"]) {
      if (typeof root[key] === "string") {
        return root[key];
      }
    }
    if (Array.isArray(root.lines)) {
      return root.lines.map((line) => (typeof line === "string" ? line : line?.text ?? "")).join("\n");
    }
  }
  return "";
}

export function stripAnsi(text) {
  return String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

// Words as a terminal may be handed them: \r\n and \r to \n, a tab to a space,
// every other control character out. A live terminal reads its input as keys,
// so an ESC inside a message is the start of a key sequence, and one that
// spells the end of a paste would cut the paste short.
export function typedText(raw) {
  return (
    String(raw ?? "")
      .replace(/\r\n?/g, "\n")
      .replace(/\t/g, " ")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, "")
      .trim()
  );
}

// The words as one paste (bracketed paste: ESC[200~ … ESC[201~). `pane
// send-text` writes its argument as it is, in one write, and an agent's TUI
// takes characters that arrive together as typing: Codex reads an Enter that
// follows within 120 ms as a line break, and a dialog reads each character as
// one of its keys. Marked as a paste, the whole text goes where the cursor is,
// line breaks included, and the Enter after it submits (measured on Codex
// 0.173 and Claude Code 2.1: its prompt box, a question folded up or out, the
// notes of a question form, a permission dialog's reason).
export function pasteText(paneId, text, run = runHerdr) {
  return run(["pane", "send-text", paneId, `\x1b[200~${typedText(text)}\x1b[201~`]);
}

export function readPaneScreen(paneId, options = {}, run = runHerdr) {
  if (!paneId) {
    return "";
  }
  const recent = Boolean(options.recent);
  const attempts = recent
    ? [
        ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", "120", "--format", "text"],
        ["agent", "read", paneId, "--source", "recent-unwrapped", "--lines", "120", "--format", "text"],
        ["pane", "read", paneId, "--source", "recent", "--lines", "120", "--format", "text"],
        ["pane", "read", paneId, "--source", "visible", "--format", "text"],
      ]
    : [
        ["pane", "read", paneId, "--source", "visible", "--format", "text"],
        ["pane", "read", paneId, "--source", "detection"],
        ["agent", "read", paneId, "--source", "visible", "--format", "text"],
      ];
  for (const args of attempts) {
    const result = run(args);
    if (result.error || result.status !== 0 || !result.stdout?.trim()) {
      continue;
    }
    try {
      const text = stripAnsi(extractReadText(JSON.parse(result.stdout))).trim();
      if (text) {
        return text;
      }
    } catch {
      const text = stripAnsi(result.stdout).trim();
      if (text) {
        return text;
      }
    }
  }
  return "";
}

// The visible screen with its styling kept. Only for what plain text cannot
// tell: an empty prompt box shows a dim placeholder ("Try …", "Ask Codex to do
// anything") that reads exactly like a draft once the attributes are gone.
export function readPaneScreenAnsi(paneId, run = runHerdr) {
  if (!paneId) {
    return "";
  }
  const result = run(["pane", "read", paneId, "--source", "visible", "--format", "ansi"]);
  if (result?.error || result?.status !== 0 || !result?.stdout) {
    return "";
  }
  try {
    const parsed = JSON.parse(result.stdout);
    return extractReadText(parsed);
  } catch {
    return result.stdout;
  }
}

// One blank read means nothing: Codex clears and redraws the pane the moment a
// dialog is answered, and Herdr can emit `blocked` into that gap. Keep asking
// for a few seconds, and only then believe the emptiness. Returns the last
// value read, so the caller still sees "" when the pane really is empty.
//
// `ready` is what counts as settled. Blank is the default and is all `blocked`
// needs, since its own gate re-checks the screen afterwards. A `done` read can
// come back non-blank and still be mid-redraw — the prompt box and the mode
// footer are drawn before the turn above them — so that caller waits for a read
// it can actually report instead.
export async function readScreenSettled(
  read,
  { attempts = 6, delayMs = 500, sleep: wait = sleep, ready } = {},
) {
  const settled = ready ?? ((text) => Boolean(String(text).trim()));
  let text = "";
  for (let attempt = 0; attempt < attempts; attempt++) {
    text = (await read()) ?? "";
    if (settled(text)) {
      return text;
    }
    if (attempt < attempts - 1) {
      await wait(delayMs);
    }
  }
  return text;
}
