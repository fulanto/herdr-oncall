// A fake herdr for one pane, for tests that type into it.
//
// The pane is one herdr calls `state.status` (blocked unless said), showing
// `state.screen`, or `state.ansi` to a styled read. `state.after` sees every
// call that is not a read and may change what the pane shows next;
// `state.fail` may answer a call with a failure. Every call is pushed to
// `calls` as one line.
export function pane(calls, state) {
  return (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pane" && args[1] === "get") {
      return { status: 0, stdout: JSON.stringify({ result: { agent_status: state.status ?? "blocked" } }) };
    }
    if (args[1] === "read") {
      const text = args.includes("ansi") ? (state.ansi ?? state.screen) : state.screen;
      return { status: 0, stdout: JSON.stringify({ result: { read: { text } } }) };
    }
    if (args[0] === "agent" && args[1] === "get") {
      return { status: 1, stdout: "", stderr: "agent_not_found" };
    }
    state.after?.(args, state);
    return state.fail?.(args) ?? { status: 0, stdout: "" };
  };
}

// The calls that put something into the pane.
export const typed = (calls) => calls.filter((call) => /^pane send-(?:keys|text) |^agent prompt /.test(call));
