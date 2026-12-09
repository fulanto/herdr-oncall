import { askedPing } from "../lib/index.mjs";
import { herdrErrorText, herdrFailed, refusedNotice } from "./reply.mjs";

// A desktop panel hands the answer it was given (a button, or typed words) to
// deliverReply, and what comes back decides what the panel does next. Two
// panels do this: the hook's (hooks/notify.mjs) and the one an escalation
// opens when no phone is paired (escalation.mjs). Each carried the decision
// inline, one in a script no test can import and one inside a promise chain,
// so no test ever ran it, and the two had begun to differ. It is here once,
// with every edge a parameter: panelStep decides, panelChain keeps the panel
// up, and the caller says how its panel is shown and what its views are.

// What a panel's answer is to the pane: a button's own key, or its number when
// the choice names none; typed words as they are.
export function panelTyped(options, result) {
  return result.kind === "button" ? (options[result.index]?.send ?? String(result.index + 1)) : result.text;
}

function staleStep(result, { say, room }) {
  const changed = result.reason === "changed";
  const notSent = say("not sent", changed ? "the dialog changed" : "the dialog was already answered");
  if (changed && room) {
    return { outcome: "stale", lines: [notSent, say("follows on", "showing the dialog that is up now")], screen: result.screen };
  }
  return { outcome: "resolved", lines: [notSent, say("closed", "nothing left to answer")] };
}

function moreStep(view, more, say) {
  const { item, answers, questions } = more;
  const { note, ...shown } = view;
  return {
    outcome: "more",
    lines: [
      say("noted", `question ${item} of ${questions.length} has its answer`),
      say("follows on", `question ${item + 1} of ${questions.length}`),
    ],
    next: { ...shown, ...askedPing(questions, item), asked: { item, answers, questions } },
    more,
  };
}

function refusedStep(view, result, { say, room }) {
  const notice = refusedNotice(result);
  const notSent = say("not sent", notice.log);
  if (!room) {
    return { outcome: "refused", lines: [notSent] };
  }
  return {
    outcome: "refused",
    lines: [notSent, say("follows on", "the same dialog, its answer was not typed")],
    next: { ...view, note: notice.text },
  };
}

// What a panel does once its answer has been through deliverReply.
//
// `view` is what the panel showed: { body, options, fingerprint, call, asked,
// note } and whatever else its caller keeps on it. `name` and `where` head the
// log lines (`panel sent · <where>`, `escalation panel sent · <label>`).
// `room` is whether the caller will open its panel once more; without it the
// chain ends here.
//
// Returns { outcome, lines, next?, screen?, more? }:
//
//   sent      the key or the words went in.
//   failed    herdr would not take them. Its line is the one error.
//   declined  words on an approval: it was refused, and the words went in (or
//             did not) as what to do instead. Nothing is followed after it:
//             what the agent prints about a refusal is not its next question.
//             The chat path pinged such a line as a new dialog once (see
//             finishDelivery), and a panel reads the screen the same way.
//   refused   nothing was typed, the dialog takes no typed words: `next` is
//             the same view with the reason under it, so its buttons are
//             still there to press.
//   more      one question of a call that asks several has its answer, and
//             nothing is typed until the last has: `next` is the next
//             question, `more` the answers so far.
//   stale     the click did not land, another dialog is up: `screen` is what
//             the pane shows now, for the caller to build its view from.
//   resolved  the click did not land and nothing is left to answer here.
export function panelStep(view, result, { name = "panel", where, room = true } = {}) {
  const say = (what, detail) => [`${name} ${what}`, where, detail].filter(Boolean).join(" · ");
  const got = result ?? {};
  if (got.stale) {
    return staleStep(got, { say, room });
  }
  if (got.more) {
    return moreStep(view, got.more, say);
  }
  if (got.refused) {
    return refusedStep(view, got, { say, room });
  }
  const failed = herdrFailed(result);
  if (got.declined) {
    const became = failed ? `the words did not go in: ${herdrErrorText(result)}` : "the words went in as what to do instead";
    return { outcome: "declined", lines: [say("declined", became)] };
  }
  if (failed) {
    return { outcome: "failed", lines: [`${say("delivery failed")}: ${herdrErrorText(result)}`] };
  }
  return { outcome: "sent", lines: [say("sent")] };
}

export function printPanelStep(step, { log = console.log, error = console.error } = {}) {
  for (const line of step.lines) {
    (step.outcome === "failed" ? error : log)(line);
  }
}

// The view the panel shows after `step`, or nothing when the chain ends there.
function viewAfter(view, step, room, { viewOf, follow }) {
  if (step.screen) {
    return viewOf(step.screen, view);
  }
  if (step.next) {
    return step.next;
  }
  // Only an answer that went to the pane can have a question behind it.
  const went = step.outcome === "sent" || step.outcome === "failed";
  return went && follow ? follow(view, step, room) : undefined;
}

// A panel kept up for as long as there is something to answer in it: shown,
// its answer delivered, and whatever panelStep says comes next shown in turn.
//
//   show(view)            shows the panel once: { outcome: "answered", typed }
//                         or { outcome } for a panel that ended some other way
//                         (timed out, dismissed, the pane moved on), which
//                         ends the chain with that outcome
//   deliver(typed, view)  types the answer: deliverReply's result
//   viewOf(screen, view)  the view of the dialog now on `screen`, where a
//                         click did not land because the dialog had changed
//   follow(view, step, room)  optional: after an answer that went in, the view
//                         of the question that took its place (a form moves on
//                         in place, and herdr reports nothing for it)
//   onStep(step, view)    after each answer; prints the step's lines unless
//                         given
//   reopens               how often the panel comes back after its first
//                         showing for an answer that did not simply go in
//
// Returns "handled" (the last answer went to the pane), "resolved" (nothing
// left to answer), "refused" (the last answer was not typed, and the panel
// will not come back again), or the outcome `show` ended on.
export async function panelChain(first, { show, deliver, viewOf, follow, onStep = (step) => printPanelStep(step), name, where, reopens }) {
  let view = first;
  for (let opened = 0; ; opened++) {
    const shown = await show(view);
    if (shown.outcome !== "answered") {
      return shown.outcome;
    }
    const room = opened < reopens;
    const step = panelStep(view, await deliver(shown.typed, view), { name, where, room });
    onStep(step, view);
    view = await viewAfter(view, step, room, { viewOf, follow });
    if (!view) {
      return step.outcome === "resolved" || step.outcome === "refused" ? step.outcome : "handled";
    }
  }
}
