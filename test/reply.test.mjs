import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  classifyDelivery,
  deliverReply,
  handleTelegramUpdate,
  herdrErrorText,
  herdrFailed,
  lastOutbound,
  lookupOutbound,
  namedReplyKey,
  rememberOutbound,
  replyFingerprint,
  resolveReplyTarget,
  usableCardFor,
} from "../src/inbound/reply.mjs";
import { callState, dialogFingerprint } from "../src/lib/index.mjs";
import { screenFixture } from "./helpers/screens.mjs";
import { pane, typed } from "./helpers/pane.mjs";

test("blocked replies become keys or typed enter", () => {
  assert.deepEqual(classifyDelivery("blocked", "esc"), { mode: "keys", keys: ["esc"] });
  assert.deepEqual(classifyDelivery("blocked", "y"), { mode: "keys", keys: ["y"] });
  assert.deepEqual(classifyDelivery("blocked", "p"), { mode: "keys", keys: ["p"] });
  assert.deepEqual(classifyDelivery("blocked", "Enter"), { mode: "keys", keys: ["enter"] });
  assert.deepEqual(classifyDelivery("blocked", "don't delete that"), { mode: "text-enter" });
});

test("done and idle replies are new prompts", () => {
  assert.deepEqual(classifyDelivery("done", "ship it"), { mode: "prompt" });
  assert.deepEqual(classifyDelivery("idle", "next task"), { mode: "prompt" });
  assert.deepEqual(classifyDelivery("working", "stop"), { mode: "prompt" });
});

test("namedReplyKey maps aliases", () => {
  assert.equal(namedReplyKey("escape"), "esc");
  assert.equal(namedReplyKey("yes"), undefined);
});

test("outbound maps telegram message ids to panes", () => {
  const dir = mkdtempSync(join(tmpdir(), "oncall-out-"));
  const previous = process.env.HERDR_PLUGIN_STATE_DIR;
  process.env.HERDR_PLUGIN_STATE_DIR = dir;
  try {
    rememberOutbound(
      { messageId: 42, paneId: "w8:p1", status: "blocked", where: "api-service · simple" },
      1000,
    );
    const hit = lookupOutbound(42, 1000);
    assert.equal(hit.paneId, "w8:p1");
    assert.equal(lastOutbound(1000).paneId, "w8:p1");
    const byReply = resolveReplyTarget({ reply_to_message: { message_id: 42 } }, 1000);
    assert.equal(byReply.where, "api-service · simple");
    const bare = resolveReplyTarget({ text: "go" }, 1000);
    assert.equal(bare.paneId, "w8:p1");
  } finally {
    if (previous === undefined) {
      delete process.env.HERDR_PLUGIN_STATE_DIR;
    } else {
      process.env.HERDR_PLUGIN_STATE_DIR = previous;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const DIALOG = [
  "⏺ Bash(rm -rf -- /tmp/draft)",
  "",
  "  Do you want to proceed?",
  "  ❯ 1. Yes",
  "    2. No",
  "",
  "  Esc to cancel · Tab to amend",
].join("\n");

// The dialog that replaced it: a different question and a different set of
// choices, so "1" means something else now.
const NEXT_DIALOG = [
  "⏺ Bash(git push --force)",
  "",
  "  Do you want to force-push to main?",
  "  ❯ 1. Yes",
  "    2. Yes, and don't ask again for git push",
  "    3. No",
  "",
  "  Esc to cancel · Tab to amend",
].join("\n");

// A herdr stand-in: records every argv, reports the pane blocked, and serves
// whatever screen the test says is on it now.
function fakeHerdr(screen, calls) {
  return (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pane" && args[1] === "get") {
      return { status: 0, stdout: JSON.stringify({ result: { agent: { state: "blocked" } } }) };
    }
    if (args[1] === "read") {
      return { status: 0, stdout: JSON.stringify({ result: { read: { text: screen } } }) };
    }
    return { status: 0, stdout: "" };
  };
}

test("outbound remembers what the dialog was asking", () => {
  const dir = mkdtempSync(join(tmpdir(), "oncall-fp-"));
  const previous = process.env.HERDR_PLUGIN_STATE_DIR;
  process.env.HERDR_PLUGIN_STATE_DIR = dir;
  try {
    const fingerprint = dialogFingerprint(DIALOG);
    rememberOutbound(
      {
        messageId: 7,
        paneId: "w8:p1",
        status: "blocked",
        where: "api-service · main",
        fingerprint,
        options: [{ key: "1", send: "1", label: "Yes" }],
      },
      1000,
    );
    const hit = lookupOutbound(7, 1000);
    assert.equal(hit.fingerprint, fingerprint);
    assert.deepEqual(hit.options, [{ key: "1", send: "1", label: "Yes" }]);
    assert.equal(lastOutbound(1000).fingerprint, fingerprint);
  } finally {
    if (previous === undefined) {
      delete process.env.HERDR_PLUGIN_STATE_DIR;
    } else {
      process.env.HERDR_PLUGIN_STATE_DIR = previous;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a button tapped after the dialog changed presses nothing", async () => {
  const calls = [];
  const result = await deliverReply("w8:p1", "1", "blocked", {
    fingerprint: dialogFingerprint(DIALOG),
    run: fakeHerdr(NEXT_DIALOG, calls),
  });
  assert.equal(result.stale, true);
  assert.equal(herdrFailed(result), true);
  assert.match(herdrErrorText(result), /dialog changed since this ping/);
  assert.equal(
    calls.some((call) => call.includes("send-keys") || call.includes("send-text") || call.includes("prompt")),
    false,
    "nothing may reach the pane",
  );
});

test("a reply to a dialog that is still up goes through", async () => {
  const calls = [];
  const result = await deliverReply("w8:p1", "1", "blocked", {
    fingerprint: dialogFingerprint(DIALOG),
    run: fakeHerdr(DIALOG, calls),
  });
  assert.equal(result.stale, undefined);
  assert.equal(herdrFailed(result), false);
  assert.equal(calls.at(-1), "pane send-keys w8:p1 1");
});

test("a dialog that is gone entirely is stale too", async () => {
  const calls = [];
  const idle = ["⏺ done.", "", "❯", "  ➜ repo git:(main) ctx:20% Opus 5"].join("\n");
  const result = await deliverReply("w8:p1", "esc", "blocked", {
    fingerprint: dialogFingerprint(DIALOG),
    run: fakeHerdr(idle, calls),
  });
  assert.equal(result.stale, true);
  assert.equal(
    calls.some((call) => call.includes("send-keys")),
    false,
  );
});

test("no fingerprint and an unreadable pane both keep the old behaviour", async () => {
  const legacy = [];
  // Records written before fingerprints existed carry none: send as before.
  // (The pane is read all the same now, to see what the key would land in: a
  // key typed at Codex's folded-up question stays in its prompt box.)
  assert.equal(herdrFailed(await deliverReply("w8:p1", "y", "blocked", { run: fakeHerdr(NEXT_DIALOG, legacy) })), false);
  assert.equal(legacy.at(-1), "pane send-keys w8:p1 y");

  // Herdr cannot read the pane: refusing every reply would be worse than sending.
  const blind = [];
  const run = (args) => {
    blind.push(args.join(" "));
    if (args[0] === "pane" && args[1] === "get") {
      return { status: 0, stdout: JSON.stringify({ result: { agent: { state: "blocked" } } }) };
    }
    if (args[1] === "read") {
      return { status: 1, stdout: "", stderr: "pane not found" };
    }
    return { status: 0, stdout: "" };
  };
  const result = await deliverReply("w8:p1", "y", "blocked", { fingerprint: dialogFingerprint(DIALOG), run });
  assert.equal(result.stale, undefined);
  assert.equal(blind.at(-1), "pane send-keys w8:p1 y");
});

test("a done ping is never fingerprint-checked", async () => {
  const calls = [];
  // Even handed a real fingerprint, with that dialog gone from the screen: a
  // done ping is about the pane, not about a dialog, so nothing on screen can
  // make the new instruction stale.
  const result = await deliverReply("w8:p1", "ship it", "done", {
    fingerprint: dialogFingerprint(DIALOG),
    run: (args) => {
      calls.push(args.join(" "));
      if (args[0] === "pane" && args[1] === "get") {
        return { status: 0, stdout: JSON.stringify({ result: { agent_status: "idle" } }) };
      }
      if (args[1] === "read") {
        const idle = ["⏺ removed /tmp/draft.", "", "❯", "  ➜ repo git:(main) ctx:20% Opus 5"].join("\n");
        return { status: 0, stdout: JSON.stringify({ result: { read: { text: idle } } }) };
      }
      return { status: 0, stdout: "" };
    },
  });
  assert.equal(result.stale, undefined);
  assert.equal(herdrFailed(result), false);
  assert.equal(calls.at(-1), "agent prompt w8:p1 ship it");
});

// Claude Code's multi-question form, on a pane Herdr reports `idle`: it never
// saw the form, so its status says nothing is waiting.
const FORM = [
  "←  ☐ 切换方式  ☐ 发布保护  ✔ Submit  →",
  "",
  "Worker 的 Supabase 配置怎么切？",
  "",
  "❯ 1. 另建境内配置文件 (Recommended)",
  "  2. 直接改默认配置",
  "  3. Type something.",
  "",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
].join("\n");

function idleHerdr(screen, calls) {
  return (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pane" && args[1] === "get") {
      return { status: 0, stdout: JSON.stringify({ result: { agent_status: "idle" } }) };
    }
    if (args[1] === "read") {
      return { status: 0, stdout: JSON.stringify({ result: { read: { text: screen } } }) };
    }
    return { status: 0, stdout: "" };
  };
}

test("a tap on a menu herdr calls idle is a keypress, not a prompt", async () => {
  // `agent prompt` submits: the "1" picks the first choice, the form moves to
  // its next tab, and the Enter after it answers that question as well.
  const calls = [];
  const result = await deliverReply("w8:p1", "1", "blocked", {
    fingerprint: dialogFingerprint(FORM),
    run: idleHerdr(FORM, calls),
  });
  assert.equal(herdrFailed(result), false);
  assert.equal(calls.at(-1), "pane send-keys w8:p1 1");
  assert.equal(
    calls.some((call) => call.includes("agent prompt")),
    false,
  );
});

test("a bare reply lands on the open menu the same way", async () => {
  // No fingerprint and a done ping: still a menu on screen, still one key.
  const calls = [];
  const result = await deliverReply("w8:p1", "2", "done", { run: idleHerdr(FORM, calls) });
  assert.equal(herdrFailed(result), false);
  assert.equal(calls.at(-1), "pane send-keys w8:p1 2");
});

test("a tap is checked against the screen even while herdr calls the pane working", async () => {
  // `pane get` lags behind the terminal: the next dialog is already drawn while
  // herdr still reports the previous state. Gating the check on the live status
  // is what let a stale tap through as a prompt.
  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pane" && args[1] === "get") {
      return { status: 0, stdout: JSON.stringify({ result: { agent_status: "working" } }) };
    }
    if (args[1] === "read") {
      return { status: 0, stdout: JSON.stringify({ result: { read: { text: NEXT_DIALOG } } }) };
    }
    return { status: 0, stdout: "" };
  };
  const result = await deliverReply("w8:p1", "1", "blocked", {
    fingerprint: dialogFingerprint(DIALOG),
    run,
  });
  assert.equal(result.stale, true);
  assert.equal(
    calls.some((call) => call.includes("agent prompt")),
    false,
    "a stale tap must not become a prompt either",
  );
});

test("herdr contradicting a stale pane status re-opens the dialog check", async () => {
  // `pane get` still reports the previous detection pass, so the reply is
  // classified as a prompt; `agent prompt` then says agent_blocked, which means
  // a dialog is up after all — and it is not the one this button belonged to.
  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pane" && args[1] === "get") {
      return { status: 0, stdout: JSON.stringify({ result: { agent_status: "working" } }) };
    }
    if (args[1] === "read") {
      return { status: 0, stdout: JSON.stringify({ result: { read: { text: NEXT_DIALOG } } }) };
    }
    if (args[0] === "agent" && args[1] === "prompt") {
      return { status: 1, stdout: "", stderr: "pane is agent_blocked" };
    }
    return { status: 0, stdout: "" };
  };
  const result = await deliverReply("w8:p1", "1", "blocked", {
    fingerprint: dialogFingerprint(DIALOG),
    run,
  });
  assert.equal(result.stale, true);
  assert.equal(
    calls.some((call) => call.includes("send-text") || call.includes("send-keys")),
    false,
    "the fallback must not type into a dialog it was never shown",
  );
});

test("the same fallback still delivers when the dialog matches", async () => {
  // A y/n prompt draws no menu, so nothing on screen overrules the stale
  // `working` and the reply goes out as a prompt first.
  const yesNo = [
    "⏺ Bash(rm -rf -- /tmp/draft)",
    "",
    "  Do you want to remove the draft? (y/n)",
    "",
    "  Esc to cancel",
  ].join("\n");
  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pane" && args[1] === "get") {
      return { status: 0, stdout: JSON.stringify({ result: { agent_status: "working" } }) };
    }
    if (args[1] === "read") {
      return { status: 0, stdout: JSON.stringify({ result: { read: { text: yesNo } } }) };
    }
    if (args[0] === "agent" && args[1] === "prompt") {
      return { status: 1, stdout: "", stderr: "pane is agent_blocked" };
    }
    return { status: 0, stdout: "" };
  };
  const result = await deliverReply("w8:p1", "y", "blocked", {
    fingerprint: dialogFingerprint(yesNo),
    run,
  });
  assert.equal(herdrFailed(result), false);
  assert.ok(calls.includes("agent prompt w8:p1 y"), calls.join("\n"));
  assert.equal(calls.at(-1), "pane send-keys w8:p1 y");

  // Words are another matter: a y/n prompt reads each character as its key,
  // so they are not typed into it (they used to be, with an Enter after).
  calls.length = 0;
  const words = await deliverReply("w8:p1", "keep going", "blocked", { fingerprint: dialogFingerprint(yesNo), run });
  assert.equal(words.refused, "dialog");
  assert.equal(
    calls.some((call) => call.includes("send-text") || call.includes("send-keys")),
    false,
  );
});

// The pane after the dialog was answered in the terminal: nothing is waiting.
const MOVED_ON = ["⏺ removed /tmp/draft.", "", "❯", "  ➜ repo git:(main) ctx:20% Opus 5"].join("\n");

async function withStateDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "oncall-inbound-"));
  const previous = process.env.HERDR_PLUGIN_STATE_DIR;
  process.env.HERDR_PLUGIN_STATE_DIR = dir;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.HERDR_PLUGIN_STATE_DIR;
    } else {
      process.env.HERDR_PLUGIN_STATE_DIR = previous;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// Telegram and herdr as recorders, so the whole inbound path runs offline.
function inboundDeps(screen, calls, sent) {
  return {
    token: "t",
    chatId: "55",
    send: async (_token, _chat, text) => {
      sent.push(text);
    },
    answer: async () => {},
    run: (args) => {
      calls.push(args.join(" "));
      if (args[0] === "pane" && args[1] === "get") {
        return { status: 0, stdout: JSON.stringify({ result: { agent_status: "idle" } }) };
      }
      if (args[1] === "read") {
        return { status: 0, stdout: JSON.stringify({ result: { read: { text: screen } } }) };
      }
      return { status: 0, stdout: "" };
    },
  };
}

test("an explicit reply is bound to its dialog, a bare message is not", async () => {
  await withStateDir(async () => {
    rememberOutbound({
      messageId: 7,
      paneId: "w8:p1",
      status: "blocked",
      where: "api-service · main",
      fingerprint: dialogFingerprint(DIALOG),
      options: [{ key: "1", send: "1", label: "Yes" }],
    });

    // Replying to that ping means answering that dialog — and it is gone.
    const explicitCalls = [];
    const explicitSent = [];
    const explicit = await handleTelegramUpdate(
      { message: { text: "1", chat: { id: 55 }, reply_to_message: { message_id: 7 } } },
      inboundDeps(MOVED_ON, explicitCalls, explicitSent),
    );
    assert.equal(explicit.stale, true);
    assert.match(explicitSent.at(-1), /^这个确认已经处理过了 · api-service · main$/);
    assert.equal(
      explicitCalls.some((call) => call.includes("send-keys") || call.includes("agent prompt")),
      false,
    );

    // The same record reached by a bare message is just "the pane I last heard
    // from": a new instruction, with no dialog to verify.
    const bareCalls = [];
    const bareSent = [];
    const bare = await handleTelegramUpdate(
      { message: { text: "start the next task", chat: { id: 55 } } },
      inboundDeps(MOVED_ON, bareCalls, bareSent),
    );
    assert.equal(bare.ok, true);
    // The same screen that made the explicit reply stale: had the fingerprint
    // been checked, this would have been refused too.
    assert.equal(bare.stale, undefined, "a bare message is about the pane, so nothing is fingerprint-checked");
    assert.equal(bareCalls.at(-1), "agent prompt w8:p1 start the next task");
    assert.match(bareSent.at(-1), /^sent · /);
  });
});

test("resolveReplyTarget says which replies carry a fingerprint", async () => {
  await withStateDir(() => {
    const fingerprint = dialogFingerprint(DIALOG);
    rememberOutbound({ messageId: 7, paneId: "w8:p1", status: "blocked", fingerprint });
    const explicit = resolveReplyTarget({ reply_to_message: { message_id: 7 } });
    assert.equal(explicit.explicit, true);
    assert.equal(replyFingerprint(explicit), fingerprint);
    const bare = resolveReplyTarget({ text: "go" });
    assert.equal(bare.explicit, false);
    assert.equal(replyFingerprint(bare), undefined);
  });
});

test("a button tap that names an unknown message reaches no pane", async () => {
  await withStateDir(async () => {
    rememberOutbound({
      messageId: 7,
      paneId: "w8:p1",
      status: "blocked",
      where: "api-service · main",
      fingerprint: dialogFingerprint(DIALOG),
    });
    const calls = [];
    const sent = [];
    // The record above is the most recent ping: falling back to it would press
    // "1" into a pane this button was never about.
    const result = await handleTelegramUpdate(
      {
        callback_query: {
          id: "cb1",
          data: "1",
          from: { id: 55 },
          message: { message_id: 999, chat: { id: 55 } },
        },
      },
      inboundDeps(DIALOG, calls, sent),
    );
    assert.deepEqual(result, { skipped: "no-target" });
    assert.deepEqual(calls, [], "nothing may reach herdr at all");
    assert.deepEqual(sent, ["no pane mapped for that button"]);
  });
});

function formTab(bar, question, first, second) {
  return [
    bar,
    "",
    question,
    "",
    `❯ 1. ${first}`,
    `  2. ${second}`,
    "  3. Type something.",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n");
}

const TAB_ONE = formTab(
  "←  ☐ Result card  ☐ Resend  ✔ Submit  →",
  "Where should the result card go?",
  "Inline in the thread",
  "Pinned above the input",
);
const TAB_TWO = formTab(
  "←  ☒ Result card  ☐ Resend  ✔ Submit  →",
  "Scenario user bubbles have a hover re-send button. What should happen to it?",
  "Drop it",
  "Keep it on both surfaces",
);

// A pane whose screen moves on when a key lands, the way a form does. `after`
// is what is drawn once the key is in, and `status` what Herdr says throughout.
function steppingPane({ before, after, statusBefore, statusAfter, calls }) {
  let answered = false;
  return (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pane" && args[1] === "get") {
      const status = answered ? statusAfter : statusBefore;
      return { status: 0, stdout: JSON.stringify({ result: { agent_status: status } }) };
    }
    if (args[1] === "read") {
      const text = answered ? after : before;
      return { status: 0, stdout: JSON.stringify({ result: { read: { text } } }) };
    }
    if (args[0] === "pane" && args[1] === "send-keys") {
      answered = true;
    }
    return { status: 0, stdout: "" };
  };
}

// Telegram as a recorder that hands out message ids, so a follow-on ping can be
// looked up afterwards like a real one.
function telegramRecorder(sent, { failAfter } = {}) {
  let nextId = 100;
  return async (_token, _chat, text, options = {}) => {
    if (failAfter !== undefined && sent.length >= failAfter) {
      throw new Error("fetch failed");
    }
    sent.push({ id: nextId, text, buttons: options.replyMarkup?.inline_keyboard?.map((row) => row[0].text) });
    return nextId++;
  };
}

function tapOn(messageId, data = "1") {
  return {
    callback_query: {
      id: "cb",
      data,
      from: { id: 55 },
      message: { message_id: messageId, chat: { id: 55 } },
    },
  };
}

test("the main session's form follows on as the main session's card: no location line", async () => {
  await withStateDir(async () => {
    rememberOutbound({
      messageId: 7,
      paneId: "w1Z:p1",
      status: "blocked",
      where: "projects · pane 1",
      title: "主会话在等你确认",
      fingerprint: dialogFingerprint(TAB_ONE),
      options: [],
      layout: "main",
    });
    const sent = [];
    const result = await handleTelegramUpdate(tapOn(7), {
      token: "t",
      chatId: "55",
      send: telegramRecorder(sent),
      answer: async () => {},
      wait: async () => {},
      run: steppingPane({ before: TAB_ONE, after: TAB_TWO, statusBefore: "idle", statusAfter: "idle", calls: [] }),
    });
    assert.equal(result.followed, true);
    const ping = sent[1];
    assert.match(ping.text, /^主会话在等你确认\n\n/);
    assert.ok(!ping.text.includes("projects · pane 1"));
    assert.match(ping.text, /What should happen to it\?/);
    assert.equal(lookupOutbound(ping.id).layout, "main");
  });
});

test("answering a form's question from telegram pings the next one", async () => {
  await withStateDir(async () => {
    rememberOutbound({
      messageId: 7,
      paneId: "w8:p1",
      status: "blocked",
      where: "sample-portal · release_20250101 · pane 1",
      title: "blocked · Claude",
      fingerprint: dialogFingerprint(TAB_ONE),
      options: [],
    });
    const calls = [];
    const sent = [];
    const result = await handleTelegramUpdate(tapOn(7), {
      token: "t",
      chatId: "55",
      send: telegramRecorder(sent),
      answer: async () => {},
      wait: async () => {},
      // The form Herdr called done: `idle` before the answer and after it.
      run: steppingPane({
        before: TAB_ONE,
        after: TAB_TWO,
        statusBefore: "idle",
        statusAfter: "idle",
        calls,
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.followed, true);
    assert.ok(calls.includes("pane send-keys w8:p1 1"), calls.join("\n"));
    assert.equal(sent.length, 2, "the ack, then the next question");
    assert.match(sent[0].text, /^sent · /);
    const ping = sent[1];
    assert.match(ping.text, /^blocked · Claude\nsample-portal · release_20250101 · pane 1\n/);
    assert.match(ping.text, /What should happen to it\?/);
    assert.deepEqual(ping.buttons, ["1. Drop it", "2. Keep it on both surfaces", "3. Type something."]);
    // The next ping is a ping like any other: its buttons are bound to its own
    // question, and it can be followed again from there.
    const record = lookupOutbound(ping.id);
    assert.equal(record.paneId, "w8:p1");
    assert.equal(record.status, "blocked");
    assert.equal(record.title, "blocked · Claude");
    assert.equal(record.fingerprint, dialogFingerprint(TAB_TWO));
    // No session to read the question from here, so it came off the screen,
    // and that screen is kept for a fixture.
    assert.equal(readFileSync(join(process.env.HERDR_PLUGIN_STATE_DIR, "last-blocked-screen.txt"), "utf8"), TAB_TWO);
  });
});

test("a one-off dialog answered from telegram pings nothing more", async () => {
  await withStateDir(async () => {
    rememberOutbound({
      messageId: 7,
      paneId: "w8:p1",
      status: "blocked",
      where: "api-service · main",
      fingerprint: dialogFingerprint(DIALOG),
    });
    const calls = [];
    const sent = [];
    const result = await handleTelegramUpdate(tapOn(7), {
      token: "t",
      chatId: "55",
      send: telegramRecorder(sent),
      answer: async () => {},
      wait: async () => {},
      run: steppingPane({
        before: DIALOG,
        after: "⏺ Bash(rm -rf -- /tmp/draft)\n  ⎿  Running…\n\n✢ Working… (3s · esc to interrupt)",
        statusBefore: "blocked",
        statusAfter: "working",
        calls,
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.followed, undefined);
    assert.deepEqual(
      sent.map((message) => message.text),
      ["sent · api-service · main"],
    );
  });
});

test("a refused approval is not followed like a form: what the agent prints next is not its next question", async () => {
  await withStateDir(async () => {
    // Words under Claude Code's permission card refuse the command. A live
    // run then pinged the agent's own lines about the refusal as a second
    // "blocked" question. Whatever is on screen afterwards (here another
    // question altogether), nothing is pinged from the reply: a dialog raised
    // after a refusal is a new blocked event, and the hook's to ping.
    const permission = screenFixture("claude-bash-permission");
    rememberOutbound({ messageId: 7, paneId: "w8:p1", status: "blocked", where: "api-service · main", fingerprint: dialogFingerprint(permission) });
    const calls = [];
    const sent = [];
    const result = await handleTelegramUpdate(
      { message: { message_id: 901, text: "这条先别跑，文件不对", chat: { id: 55 }, reply_to_message: { message_id: 7 } } },
      {
        token: "t",
        chatId: "55",
        send: telegramRecorder(sent),
        answer: async () => {},
        wait: async () => {},
        run: steppingPane({ before: permission, after: screenFixture("claude-ask-single"), statusBefore: "blocked", statusAfter: "blocked", calls }),
      },
    );
    assert.equal(result.declined, true);
    assert.equal(result.followed, undefined);
    assert.deepEqual(
      sent.map((message) => message.text),
      ["已拒绝，并把你的话交给了 agent · api-service · main"],
    );
  });
});

test("a lost follow-on ping does not undo the answer that went through", async () => {
  await withStateDir(async () => {
    rememberOutbound({
      messageId: 7,
      paneId: "w8:p1",
      status: "blocked",
      where: "sample-portal · pane 1",
      fingerprint: dialogFingerprint(TAB_ONE),
    });
    const calls = [];
    const sent = [];
    const result = await handleTelegramUpdate(tapOn(7), {
      token: "t",
      chatId: "55",
      // The ack goes out; the network drops the next question's ping.
      send: telegramRecorder(sent, { failAfter: 1 }),
      answer: async () => {},
      wait: async () => {},
      run: steppingPane({
        before: TAB_ONE,
        after: TAB_TWO,
        statusBefore: "idle",
        statusAfter: "idle",
        calls,
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.followed, undefined);
    assert.ok(calls.includes("pane send-keys w8:p1 1"));
    assert.equal(sent.length, 1);
  });
});

// ---------------------------------------------------------------------------
// A message with an image never goes into a dialog.

const IMAGE_PROMPT = "看下这个\n[图片] /tmp/oncall-images/feishu-om_1-1.png";

function typedSomething(calls) {
  return calls.some((call) => call.includes("send-keys") || call.includes("send-text") || call.includes("agent prompt"));
}

test("a message with an image is refused by a dialog, whether it reads as keys or as an answer", async () => {
  for (const text of ["1", "看下这个"]) {
    const calls = [];
    const result = await deliverReply("w8:p1", text, "blocked", {
      fingerprint: dialogFingerprint(DIALOG),
      run: fakeHerdr(DIALOG, calls),
      prompt: IMAGE_PROMPT,
      images: 1,
    });
    assert.equal(result.refused, "image");
    assert.equal(herdrFailed(result), true);
    assert.equal(typedSomething(calls), false, `nothing typed for ${text}`);
  }
  // A menu Herdr calls idle is a dialog all the same.
  const calls = [];
  assert.equal((await deliverReply("w8:p1", "", "done", { run: idleHerdr(FORM, calls), prompt: IMAGE_PROMPT, images: 1 })).refused, "image");
  assert.equal(typedSomething(calls), false);
});

test("herdr turning a prompt with an image away as agent_blocked types nothing", async () => {
  const calls = [];
  const result = await deliverReply("w8:p1", "看下这个", "done", {
    prompt: IMAGE_PROMPT,
    images: 1,
    run: (args) => {
      calls.push(args.join(" "));
      if (args[0] === "pane" && args[1] === "get") {
        return { status: 0, stdout: JSON.stringify({ result: { agent_status: "idle" } }) };
      }
      if (args[1] === "read") {
        return { status: 0, stdout: JSON.stringify({ result: { read: { text: "⏺ done.\n\n❯ " } } }) };
      }
      if (args[0] === "agent" && args[1] === "prompt") {
        return { status: 1, stdout: "", stderr: '{"error":{"code":"agent_blocked"}}' };
      }
      return { status: 0, stdout: "" };
    },
  });
  assert.equal(result.refused, "image");
  assert.ok(!calls.some((call) => call.includes("send-text") || call.includes("send-keys")));
});

test("a pane that is not asking anything takes the message with its image lines, as a prompt", async () => {
  const calls = [];
  const result = await deliverReply("w8:p1", "看下这个", "done", { run: idleHerdr("⏺ done.\n\n❯ ", calls), prompt: IMAGE_PROMPT, images: 1 });
  assert.equal(herdrFailed(result), false);
  assert.equal(calls.at(-1), `agent prompt w8:p1 ${IMAGE_PROMPT}`);
});

// ---------------------------------------------------------------------------
// Words for whatever is waiting, one kind of dialog at a time. Every screen is
// a capture of the real thing (test/fixtures/screens), served as what `pane
// read` returns, and what is asserted is every herdr call that types or
// presses, in order.

// The fake pane these cases type into is test/helpers/pane.mjs.
const pasted = (text) => `pane send-text w8:p1 \x1b[200~${text}\x1b[201~`;
const ENTER = "pane send-keys w8:p1 enter";
// Nothing asked by message, and herdr reads the agent's state off its screen.
const PLAIN = { askedQuestion: () => undefined, detectionSkipped: () => false, wait: async () => {} };
const WORDS = "先别动。yes 也不行，1 号方案换成 no-op。\n第二行：原因见上。";

test("words for Claude Code's question are typed and entered, as they always were", async () => {
  for (const name of ["claude-ask-single", "claude-ask-form-q1"]) {
    const calls = [];
    const result = await deliverReply("w8:p1", "我想吃 2 个芒果，不要香蕉", "blocked", { ...PLAIN, run: pane(calls, { screen: screenFixture(name) }) });
    assert.equal(herdrFailed(result), false);
    assert.deepEqual(typed(calls), ["pane send-text w8:p1 我想吃 2 个芒果，不要香蕉", ENTER], name);
    const tap = [];
    await deliverReply("w8:p1", "2", "blocked", { ...PLAIN, run: pane(tap, { screen: screenFixture(name) }) });
    assert.deepEqual(typed(tap), ["pane send-keys w8:p1 2"], `${name}: a choice is still its key`);
  }
});

test("once the cursor is on Type something else, the question takes words, and a digit is one of them", async () => {
  // The card's button for that choice (or its number) moves the cursor into a
  // text field and leaves the question open. Words then go in as they do on
  // the question; a digit no longer picks a choice, it is typed, so sent as a
  // key it would sit in the field unsubmitted under an ack that says sent.
  const screen = screenFixture("claude-ask-single-typing");
  const calls = [];
  const result = await deliverReply("w8:p1", "1 号不要，来 2 份炒饭\n第二行：加辣", "blocked", { ...PLAIN, run: pane(calls, { screen }) });
  assert.equal(herdrFailed(result), false);
  assert.deepEqual(typed(calls), ["pane send-text w8:p1 1 号不要，来 2 份炒饭\n第二行：加辣", ENTER]);
  const digit = [];
  await deliverReply("w8:p1", "2", "blocked", { ...PLAIN, run: pane(digit, { screen }) });
  assert.deepEqual(typed(digit), ["pane send-text w8:p1 2", ENTER]);
  const named = [];
  await deliverReply("w8:p1", "esc", "blocked", { ...PLAIN, run: pane(named, { screen }) });
  assert.deepEqual(typed(named), ["pane send-keys w8:p1 esc"], "a named key is still a key");
});

test("words for Codex's question form are the note on None of the above, not its keys", async () => {
  // Typed, the form kept the digits (which pick and submit) and dropped the
  // rest, or left it in the prompt box.
  const calls = [];
  const result = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, run: pane(calls, { screen: screenFixture("codex-form-2q") }) });
  assert.equal(herdrFailed(result), false);
  assert.equal(result.declined, undefined);
  assert.deepEqual(typed(calls), ["pane send-keys w8:p1 down down", pasted(WORDS), ENTER]);
  const tap = [];
  await deliverReply("w8:p1", "3", "blocked", { ...PLAIN, run: pane(tap, { screen: screenFixture("codex-form-2q") }) });
  assert.deepEqual(typed(tap), ["pane send-keys w8:p1 3"]);
});

test("words for Codex's approval refuse it with its own key and go in as the next message", async () => {
  // Typed, a `y` in them approved the command, an `n` refused it and left the
  // rest in the prompt box, and words with neither were answered by the Enter,
  // on the first choice.
  const calls = [];
  const state = {
    screen: screenFixture("codex-approval"),
    after: (args, now) => {
      if (args.join(" ") === "pane send-keys w8:p1 esc") {
        now.screen = screenFixture("codex-approval-declined");
        now.status = "idle";
      }
    },
  };
  const result = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, run: pane(calls, state) });
  assert.equal(herdrFailed(result), false);
  assert.equal(result.declined, true);
  assert.deepEqual(typed(calls), ["pane send-keys w8:p1 esc", `agent prompt w8:p1 ${WORDS}`]);

  // The dialog that will not go away gets its key and no words after it.
  const stuck = [];
  const still = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, run: pane(stuck, { screen: screenFixture("codex-approval") }) });
  assert.equal(herdrFailed(still), true);
  assert.equal(still.declined, true);
  assert.deepEqual(typed(stuck), ["pane send-keys w8:p1 esc"]);
});

test("after the refusal the words wait for the turn to wind down, but not for ever", async () => {
  // herdr calls the pane working for a moment while the refused turn ends. A
  // prompt sent then counts as one that interrupts a turn, so it is held back
  // until herdr says otherwise, for a bounded number of reads.
  const winding = (reads) => {
    const calls = [];
    let left = reads;
    const state = {
      screen: screenFixture("codex-approval"),
      after: (args, now) => {
        if (args.join(" ") === "pane send-keys w8:p1 esc") {
          now.screen = screenFixture("codex-approval-declined");
          now.status = "working";
        }
      },
    };
    const run = pane(calls, state);
    return {
      calls,
      run: (args) => {
        if (args[0] === "pane" && args[1] === "get" && state.status === "working" && left-- <= 0) {
          state.status = "idle";
        }
        return run(args);
      },
    };
  };
  const statusReadsAfterKey = (calls) => calls.slice(calls.indexOf("pane send-keys w8:p1 esc")).filter((call) => call.startsWith("pane get ")).length;

  const brief = winding(2);
  const result = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, run: brief.run });
  assert.equal(result.declined, true);
  assert.equal(herdrFailed(result), false);
  assert.deepEqual(typed(brief.calls), ["pane send-keys w8:p1 esc", `agent prompt w8:p1 ${WORDS}`]);
  assert.equal(statusReadsAfterKey(brief.calls), 3, "two reads said working, the third idle");

  const busy = winding(1000);
  const late = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, run: busy.run });
  assert.equal(late.declined, true);
  assert.deepEqual(typed(busy.calls), ["pane send-keys w8:p1 esc", `agent prompt w8:p1 ${WORDS}`]);
  assert.equal(statusReadsAfterKey(busy.calls), 13, "twelve reads of patience, then the words go in anyway");
});

test("words for Claude Code's permission dialog are what to do instead, on No", async () => {
  // Typed, they went into the queue behind the dialog, or a letter in them
  // approved the command and the rest was lost.
  const calls = [];
  const result = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, run: pane(calls, { screen: screenFixture("claude-bash-permission") }) });
  assert.equal(herdrFailed(result), false);
  assert.equal(result.declined, true);
  assert.deepEqual(typed(calls), ["pane send-keys w8:p1 down down down", "pane send-keys w8:p1 tab", pasted(WORDS), ENTER]);
  const tap = [];
  const pressed = await deliverReply("w8:p1", "1", "blocked", { ...PLAIN, run: pane(tap, { screen: screenFixture("claude-bash-permission") }) });
  assert.equal(pressed.declined, undefined);
  assert.deepEqual(typed(tap), ["pane send-keys w8:p1 1"]);
});

test("words for Claude Code's checkbox question are its free answer, submitted", async () => {
  // Typed and entered once, the form was left on its Submit row; and a digit
  // only ticks a box.
  for (const name of ["claude-multiselect", "claude-multiselect-on-submit"]) {
    for (const text of [WORDS, "2"]) {
      const calls = [];
      const result = await deliverReply("w8:p1", text, "blocked", { ...PLAIN, run: pane(calls, { screen: screenFixture(name) }) });
      assert.equal(herdrFailed(result), false);
      assert.deepEqual(typed(calls), [pasted(text), ENTER, ENTER], `${name}: ${text}`);
    }
  }
  const cancel = [];
  await deliverReply("w8:p1", "esc", "blocked", { ...PLAIN, run: pane(cancel, { screen: screenFixture("claude-multiselect") }) });
  assert.deepEqual(typed(cancel), ["pane send-keys w8:p1 esc"]);
});

const ASKED_CALL = { agent: "codex", file: "/sessions/rollout-1.jsonl", id: "call_1", name: "request_user_input_async", asks: true, sidechain: false, waits: "message" };
const codexQuestionRecord = (id) => ({
  type: "response_item",
  payload: { type: "function_call", name: "request_user_input_async", call_id: id, arguments: JSON.stringify({ questions: [{ title: "发布收录调整", options: ["上线", "暂不推送"] }] }) },
});
const codexQuestionAccepted = (id) => ({ type: "response_item", payload: { type: "function_call_output", call_id: id, output: '{"accepted":true}' } });
const jsonl = (records) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
const WEEKEND = { call: ASKED_CALL, questions: [{ title: "周末去哪？", options: ["爬山", "看海"], text: "周末去哪？\n\n1. 爬山\n2. 看海" }] };
const STACK = {
  call: ASKED_CALL,
  questions: [
    { title: "用哪种语言？", options: ["Rust", "Go"], text: "用哪种语言？\n\n1. Rust\n2. Go" },
    { title: "用哪个数据库？", options: ["Postgres", "SQLite"], text: "用哪个数据库？\n\n1. Postgres\n2. SQLite" },
  ],
};
// What the ping of such a question records about it (rememberOutbound's
// `asked`): a reply to the ping is read against this.
const cardOf = (asked, item = 0, answers = []) => ({ item, answers, questions: asked.questions.map(({ title, options }) => ({ title, options })) });
// A reply that names the ping of the question, while its session has no user
// message after it.
const NAMED = (asked, extra = {}) => ({ ...PLAIN, call: ASKED_CALL, callState: () => "open", askedQuestion: () => asked, asked: cardOf(asked), ...extra });

test("the answer to a question Codex asked by message is pasted and entered, folded up or out", async () => {
  // Typed and entered at once, the words stayed in the prompt box: Codex took
  // the Enter for a line break.
  for (const name of ["codex-async-collapsed", "codex-async-expanded", "codex-async-expanded-free"]) {
    const calls = [];
    const state = { screen: screenFixture(name), ansi: screenFixture(name, "ansi") };
    const result = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, askedQuestion: () => WEEKEND, run: pane(calls, state) });
    assert.equal(herdrFailed(result), false, name);
    assert.deepEqual(typed(calls), [pasted(WORDS), ENTER], name);
    // And the same for a reply to the question's own ping.
    const named = [];
    await deliverReply("w8:p1", WORDS, "blocked", NAMED(WEEKEND, { run: pane(named, state) }));
    assert.deepEqual(typed(named), [pasted(WORDS), ENTER], `${name}, named`);
  }
});

test("a choice of a question asked by message goes in as its words, never as a digit", async () => {
  // The digit lands in the prompt box under the folded-up question and stays.
  const calls = [];
  const state = { screen: screenFixture("codex-async-collapsed"), ansi: screenFixture("codex-async-collapsed", "ansi") };
  const result = await deliverReply("w8:p1", "2", "blocked", NAMED(WEEKEND, { run: pane(calls, state) }));
  assert.equal(herdrFailed(result), false);
  assert.deepEqual(typed(calls), [pasted("看海"), ENTER]);
  // A number the ping did not offer is the answer as typed.
  const free = [];
  await deliverReply("w8:p1", "7", "blocked", NAMED(WEEKEND, { run: pane(free, state) }));
  assert.deepEqual(typed(free), [pasted("7"), ENTER]);
});

test("a question asked by message is not answered into a prompt box that holds a draft", async () => {
  const state = { screen: screenFixture("codex-async-collapsed-draft"), ansi: screenFixture("codex-async-collapsed-draft", "ansi") };
  for (const options of [{ ...PLAIN, askedQuestion: () => WEEKEND }, NAMED(WEEKEND)]) {
    const calls = [];
    const result = await deliverReply("w8:p1", WORDS, "blocked", { ...options, run: pane(calls, state) });
    assert.equal(result.refused, "draft");
    assert.equal(result.draft, "1");
    assert.deepEqual(typed(calls), []);
  }
});

test("a call that asks two questions is answered once, when both have their answer", async () => {
  // The first message from the prompt box answers the whole call.
  const calls = [];
  const state = { screen: screenFixture("codex-async-two-collapsed"), ansi: screenFixture("codex-async-two-collapsed", "ansi") };
  const options = NAMED(STACK, { run: pane(calls, state) });
  const first = await deliverReply("w8:p1", "1", "blocked", options);
  assert.equal(herdrFailed(first), false);
  assert.deepEqual(first.more, cardOf(STACK, 1, ["Rust"]));
  assert.deepEqual(typed(calls), [], "nothing is typed until the last answer is in");
  const second = await deliverReply("w8:p1", "都不用，换 MySQL 8", "blocked", { ...options, asked: first.more });
  assert.equal(herdrFailed(second), false);
  assert.equal(second.more, undefined);
  assert.deepEqual(typed(calls), [pasted("用哪种语言？ → Rust\n用哪个数据库？ → 都不用，换 MySQL 8"), ENTER]);

  // A message that names no ping answers the call as it is written.
  const bare = [];
  await deliverReply("w8:p1", "Rust，数据库你定", "blocked", { ...PLAIN, askedQuestion: () => STACK, run: pane(bare, state) });
  assert.deepEqual(typed(bare), [pasted("Rust，数据库你定"), ENTER]);
});

test("a call that asks two questions is not answered where one of them is folded out", async () => {
  // Folded out, what is typed answers the question shown, not the call.
  const state = { screen: screenFixture("codex-async-two-expanded"), ansi: screenFixture("codex-async-two-expanded", "ansi") };
  const named = [];
  const last = await deliverReply("w8:p1", "2", "blocked", NAMED(STACK, { asked: cardOf(STACK, 1, ["Rust"]), run: pane(named, state) }));
  assert.equal(last.refused, "unfolded");
  assert.deepEqual(typed(named), []);
  const bare = [];
  const message = await deliverReply("w8:p1", "Rust，数据库你定", "blocked", { ...PLAIN, askedQuestion: () => STACK, run: pane(bare, state) });
  assert.equal(message.refused, "unfolded");
  assert.deepEqual(typed(bare), []);
});

test("the ping of a question asked by message can be answered after its turn ended, as a message", async () => {
  // Codex takes the question off the screen when the turn ends. The reply is
  // still wanted: the tool's contract is that it arrives as a new message.
  const calls = [];
  const idle = { screen: screenFixture("codex-approval-declined"), status: "idle" };
  const result = await deliverReply("w8:p1", "2", "blocked", NAMED(WEEKEND, { askedQuestion: () => undefined, run: pane(calls, idle) }));
  assert.equal(herdrFailed(result), false);
  assert.deepEqual(typed(calls), ["agent prompt w8:p1 看海"], "the choice's words, as a prompt: nothing is asked on screen any more");

  // The main session's goes the road its chat messages go, wherever it is.
  for (const state of [idle, { screen: screenFixture("codex-async-collapsed"), ansi: screenFixture("codex-async-collapsed", "ansi") }]) {
    const direct = [];
    const routed = [];
    const toMain = async (message) => {
      routed.push(message);
      return { status: 0, stdout: "", routed: { ok: true, delivered: true } };
    };
    const handed = await deliverReply("w8:p1", "2", "blocked", NAMED(WEEKEND, { toMain, run: pane(direct, state) }));
    assert.deepEqual(routed, ["看海"]);
    assert.deepEqual(handed.routed, { ok: true, delivered: true });
    assert.deepEqual(typed(direct), []);
  }
});

test("a reply to a question asked by message is not typed into anything else", async () => {
  // An approval has come up in front of the question: the answer is not for
  // it, whoever would have typed it.
  for (const extra of [{}, { toMain: async () => assert.fail("not while a dialog is in front") }]) {
    const front = [];
    const blocked = await deliverReply("w8:p1", WORDS, "blocked", NAMED(WEEKEND, { ...extra, run: pane(front, { screen: screenFixture("codex-approval") }) }));
    assert.equal(blocked.refused, "other-dialog");
    assert.match(blocked.screen, /Would you like to run the following command\?/);
    assert.deepEqual(typed(front), []);
  }

  // herdr calls the pane blocked and the session has another question open.
  const other = [];
  const state = { screen: screenFixture("codex-async-collapsed"), ansi: screenFixture("codex-async-collapsed", "ansi") };
  const another = { ...WEEKEND, call: { ...ASKED_CALL, id: "call_2" } };
  const wrong = await deliverReply("w8:p1", "2", "blocked", NAMED(WEEKEND, { askedQuestion: () => another, run: pane(other, state) }));
  assert.equal(wrong.refused, "no-dialog");
  assert.deepEqual(typed(other), []);

  // A user message after the question is the end of it, whatever is on screen.
  const answered = [];
  const done = await deliverReply("w8:p1", "2", "blocked", NAMED(WEEKEND, { callState: () => "answered", run: pane(answered, { screen: screenFixture("codex-async-residue") }) }));
  assert.equal(done.stale, true);
  assert.equal(done.reason, "gone");
  assert.deepEqual(typed(answered), []);

  // An image is not an answer to it.
  const image = [];
  const refused = await deliverReply("w8:p1", "看图", "blocked", NAMED(WEEKEND, { images: 1, run: pane(image, state) }));
  assert.equal(refused.refused, "image");
  assert.deepEqual(typed(image), []);
});

test("nothing is typed into a dialog no way in was measured on", async () => {
  // A dialog is up and it is none of the kinds above: its buttons still work.
  const calls = [];
  const result = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, run: pane(calls, { screen: screenFixture("claude-permission-amending") }) });
  assert.equal(result.refused, "dialog");
  assert.equal(herdrFailed(result), true);
  assert.deepEqual(typed(calls), []);

  // herdr calls the pane blocked and the screen shows nothing that is known:
  // the open notes of Codex's form, its update menu.
  for (const name of ["codex-form-notes-open", "codex-startup-menu"]) {
    const unknown = [];
    const refused = await deliverReply("w8:p1", WORDS, "blocked", { ...PLAIN, run: pane(unknown, { screen: screenFixture(name) }) });
    assert.equal(refused.refused, "no-dialog", name);
    assert.deepEqual(typed(unknown), [], name);
  }
});

test("an agent whose state an integration reports still gets its words typed and entered", async () => {
  // It draws no menu at all: herdr's blocked is the hook's word, and the
  // answer it waits for is free text.
  const calls = [];
  const result = await deliverReply("w8:p1", "use the staging database", "blocked", {
    ...PLAIN,
    detectionSkipped: () => true,
    run: pane(calls, { screen: "pi\n\n  Which database should I migrate?\n\n  > " }),
  });
  assert.equal(herdrFailed(result), false);
  assert.deepEqual(typed(calls), ["pane send-text w8:p1 use the staging database", ENTER]);
});

test("herdr turning a prompt away as agent_blocked goes by what is waiting too", async () => {
  // `pane get` lagged: the question was already asked when the prompt was sent.
  const calls = [];
  const state = {
    status: "working",
    screen: screenFixture("codex-async-collapsed"),
    ansi: screenFixture("codex-async-collapsed", "ansi"),
    fail: (args) => (args[0] === "agent" && args[1] === "prompt" ? { status: 1, stdout: "", stderr: '{"error":{"code":"agent_blocked"}}' } : undefined),
  };
  const result = await deliverReply("w8:p1", WORDS, "done", { ...PLAIN, askedQuestion: () => WEEKEND, run: pane(calls, state) });
  assert.equal(herdrFailed(result), false);
  assert.deepEqual(typed(calls), [`agent prompt w8:p1 ${WORDS}`, pasted(WORDS), ENTER]);
});

// ---------------------------------------------------------------------------
// The ping of a question asked by message, from the chat's side: what a tap
// and a quoted reply do, and what the chat is told.

// The ping as the hook records it: one button per choice, numbered, the call
// it is about and the questions it asked.
function questionCard(asked, extra = {}) {
  return {
    messageId: 7,
    paneId: "w8:p1",
    status: "blocked",
    where: "sample-portal · pane 1",
    title: "blocked · Codex",
    options: asked.questions[0].options.map((label, index) => ({ key: String(index + 1), send: String(index + 1), label })),
    channel: "telegram",
    call: ASKED_CALL,
    asked: cardOf(asked),
    ...extra,
  };
}

test("automatic board messages leave the Codex question card usable", async () => {
  await withStateDir(async () => {
    const file = join(process.env.HERDR_PLUGIN_STATE_DIR, "rollout-board-card.jsonl");
    const call = { agent: "codex", file, id: "q-card", name: "request_user_input_async", asks: true, sidechain: false, waits: "message" };
    const tracking = '[看板] 追踪事件（不是用户的话，按"追踪与转达"逐行处理）：EVENT orch-cleanisp-content rollup:完成 @10:37:19';
    writeFileSync(
      file,
      [
        { type: "event_msg", payload: { type: "task_started", turn_id: "t" } },
        codexQuestionRecord("q-card"),
        codexQuestionAccepted("q-card"),
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: tracking }] } },
        { type: "event_msg", payload: { type: "user_message", message: "[看板] 接上" } },
      ].map((record) => JSON.stringify(record)).join("\n") + "\n",
    );
    rememberOutbound(questionCard(WEEKEND, { messageId: "auto-card", call }));
    assert.ok(usableCardFor("w8:p1", "q-card", { state: callState, now: 1000 }));

    const calls = [];
    const sent = [];
    const tap = await handleTelegramUpdate(
      tapOn("auto-card", "2"),
      cardDeps(calls, sent, { screen: screenFixture("codex-async-collapsed"), ansi: screenFixture("codex-async-collapsed", "ansi") }, { callState, askedQuestion: () => ({ ...WEEKEND, call }) }),
    );
    assert.equal(tap.ok, true);
    assert.equal(lookupOutbound("auto-card").spent, "sent");

    const realCall = { ...call, id: "q-real" };
    appendFileSync(file, jsonl([codexQuestionRecord(realCall.id), codexQuestionAccepted(realCall.id)]));
    rememberOutbound(questionCard(WEEKEND, { messageId: "real-card", call: realCall }));
    assert.ok(usableCardFor("w8:p1", realCall.id, { state: callState, now: 1000 }));
    appendFileSync(
      file,
      `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "[飞书] 暂不推送" }] } })}\n`,
    );
    assert.equal(usableCardFor("w8:p1", realCall.id, { state: callState, now: 1000 }), undefined);
  });
});

function cardDeps(calls, sent, state, extra = {}) {
  return {
    token: "t",
    chatId: "55",
    send: telegramRecorder(sent),
    answer: async () => {},
    wait: async () => {},
    callState: () => "open",
    askedQuestion: () => undefined,
    detectionSkipped: () => false,
    run: pane(calls, state),
    ...extra,
  };
}

test("a tap on a question's ping types the choice's words and uses the ping up", async () => {
  await withStateDir(async () => {
    rememberOutbound(questionCard(WEEKEND));
    const calls = [];
    const sent = [];
    const state = { screen: screenFixture("codex-async-collapsed"), ansi: screenFixture("codex-async-collapsed", "ansi") };
    const result = await handleTelegramUpdate(tapOn(7, "2"), cardDeps(calls, sent, state, { askedQuestion: () => WEEKEND }));
    assert.equal(result.ok, true);
    assert.deepEqual(typed(calls), [pasted("看海"), ENTER]);
    assert.deepEqual(sent.map((message) => message.text), ["sent · sample-portal · pane 1"]);
    assert.equal(lookupOutbound(7).spent, "sent");
  });
});

test("the ping still takes its answer once the turn is over, and says it was dealt with once a message followed", async () => {
  await withStateDir(async () => {
    rememberOutbound(questionCard(WEEKEND));
    const calls = [];
    const sent = [];
    const idle = { screen: screenFixture("codex-approval-declined"), status: "idle" };
    const late = await handleTelegramUpdate(tapOn(7, "1"), cardDeps(calls, sent, idle));
    assert.equal(late.ok, true);
    assert.deepEqual(typed(calls), ["agent prompt w8:p1 爬山"]);
    assert.equal(sent.at(-1).text, "sent · sample-portal · pane 1");

    // A user message has followed the question: it has its answer.
    rememberOutbound(questionCard(WEEKEND, { messageId: 8 }));
    const again = [];
    const dealt = await handleTelegramUpdate(tapOn(8, "1"), cardDeps(again, sent, idle, { callState: () => "answered" }));
    assert.equal(dealt.stale, true);
    assert.deepEqual(typed(again), []);
    assert.equal(sent.at(-1).text, "这个确认已经处理过了 · sample-portal · pane 1");
    assert.equal(lookupOutbound(8).spent, "stale");
  });
});

test("each question of a call has its own ping, and the answers go in together after the last", async () => {
  await withStateDir(async () => {
    rememberOutbound(questionCard(STACK));
    const calls = [];
    const sent = [];
    const state = { screen: screenFixture("codex-async-two-collapsed"), ansi: screenFixture("codex-async-two-collapsed", "ansi") };
    const deps = cardDeps(calls, sent, state, { askedQuestion: () => STACK });
    const first = await handleTelegramUpdate(tapOn(7, "1"), deps);
    assert.equal(first.more, true);
    assert.deepEqual(typed(calls), [], "nothing is typed for the first answer");
    assert.equal(sent[0].text, "记下了，这是第 1/2 题；答完最后一题一起送进去 · sample-portal · pane 1");
    assert.equal(lookupOutbound(7).spent, "sent");
    // The second question, under the same heading, with its own choices.
    const next = sent[1];
    assert.match(next.text, /^blocked · Codex\nsample-portal · pane 1\n\n用哪个数据库？\n\n1\. Postgres\n2\. SQLite/);
    assert.deepEqual(next.buttons, ["1. Postgres", "2. SQLite"]);
    const record = lookupOutbound(next.id);
    assert.deepEqual(record.asked, cardOf(STACK, 1, ["Rust"]));
    assert.equal(record.call.id, ASKED_CALL.id);
    assert.equal(record.fingerprint, undefined);

    // A quoted reply in words answers it, and now the call gets its message.
    const reply = { message: { message_id: 900, text: "都不用，换 MySQL 8", chat: { id: 55 }, reply_to_message: { message_id: next.id } } };
    const second = await handleTelegramUpdate(reply, deps);
    assert.equal(second.ok, true);
    assert.deepEqual(typed(calls), [pasted("用哪种语言？ → Rust\n用哪个数据库？ → 都不用，换 MySQL 8"), ENTER]);
    assert.equal(sent.at(-1).text, "sent · sample-portal · pane 1");
    assert.equal(lookupOutbound(next.id).spent, "sent");
  });
});

test("a dialog in front of the question gets a card of its own, and the question's ping stays usable", async () => {
  await withStateDir(async () => {
    // herdr has called the pane blocked since the question was asked, so it
    // fired no event for the approval that came up later: nobody was pinged.
    rememberOutbound(questionCard(WEEKEND));
    const calls = [];
    const sent = [];
    const result = await handleTelegramUpdate(tapOn(7, "2"), cardDeps(calls, sent, { screen: screenFixture("codex-approval") }, { askedQuestion: () => WEEKEND }));
    assert.equal(result.refused, "other-dialog");
    assert.equal(result.offered, true);
    assert.deepEqual(typed(calls), []);
    assert.equal(sent[0].text, "屏幕上现在是另一个确认框，这条没送；先处理那一个，再回这条 · sample-portal · pane 1\n那个确认框的卡片在下面");
    assert.equal(sent[1].buttons.length, 3);
    assert.equal(sent[1].buttons[0], "1. Yes, proceed");
    assert.equal(lookupOutbound(sent[1].id).fingerprint, dialogFingerprint(screenFixture("codex-approval").trimEnd()));
    assert.equal(lookupOutbound(7).spent, undefined, "the question can still be answered from its ping");
  });
});
