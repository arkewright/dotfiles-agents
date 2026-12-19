---
name: pi-subagents
description: Delegate a self-contained survey or independent work to a background interactive Pi subagent running in tmux and communicating over agent-bus. Use to keep large exploration out of the main context, get a fresh-mind review, or run several directions in parallel.
compatibility: Pi
---

# Pi subagents

Run a subagent as an interactive `pi` process inside a tmux window using `job_start` with
`pty: true`. It runs a live Pi TUI that the user can attach to and inspect or take over anytime,
joins the shared `agent-bus` automatically (`PI_AGENT_BUS` and `PI_AGENT_PARENT` are propagated by
`jobs`), and communicates via `agent_send`.

When `job_start` takes `sandbox`, pass `{"dangerouslySkipSandbox": true}`: the child is a full `pi`
that needs network and session files. Bound its tools with `--permissions` and `--reviewer deny`,
and keep the command a single `pi ...` invocation so the sandbox recognizes the bound.

## Start fresh

Start each new child with a fresh conversation. It loads its own project instructions and tools,
not the parent's conversation. Supply the task, relevant paths, constraints, and any findings it
needs; keep the handoff focused rather than copying the parent transcript.

Use a matching `<name>` for `job_start.name`, `--agent-name`, and `--session-id "$PI_SESSION_ID.<name>"`
so the agent name, job name, and tmux window name stay identical. `<name>` must contain no
whitespace and end with a letter or digit.

```
job_start
  name:    review
  pty:     true
  sandbox: {"dangerouslySkipSandbox": true}
  command: pi --session-id "$PI_SESSION_ID.review" --agent-name review --model "$PI_PROVIDER/$PI_MODEL" --thinking "$PI_REASONING_LEVEL" --permissions read-only --reviewer deny "You are a subagent; do not spawn subagents. Do not send routine progress updates; use agent_send to contact your parent only when blocked, needing a decision, or reporting final findings. Rename yourself with agent_rename when your task or phase changes and a clearer name helps. After sending your final report: if schedule_task is available, schedule a 5m prompt task to call agent_kill (cancel it if a follow-up arrives, then reschedule 5m after finishing); otherwise call agent_kill immediately. Task: review the unstaged changes in src/ for correctness. Do not edit files. Return concrete findings with file:line evidence."
```

`--model` and `--thinking` keep the child on your current model and effort; change them to give the
child a different one.

## Communication and naming

- **Do not disturb unnecessarily**: subagents should not stream routine status updates. They may
  use `agent_send` anytime to ask a blocking question, flag a critical issue, or deliver the final
  report.
- **Long reports**: give the child a handover path inside your scratchpad (and include its
  directory in `writableLocations` when `--permissions` is restricted), then have it send a concise
  summary plus the file path via `agent_send`.
- **Keep `agent name == job name == tmux window name`**: when a subagent's task or phase shifts and
  updating the name helps the user identify the window, the child calls `agent_rename`. `jobs`
  automatically syncs the rename to the parent's `job.name` and tmux window name.

## Exit lifecycle

- **With a scheduler extension (`schedule_task` available, e.g. `pi-scheduler`)**: after sending
  its final report via `agent_send`, the subagent schedules a one-shot `5m` prompt task to call
  `agent_kill` if no follow-up arrives. If the parent sends a follow-up within those 5 minutes, the
  subagent cancels the pending exit task (`cancel_scheduled_task`), completes the follow-up,
  reports back, and schedules a fresh `5m` exit task.
- **Without a scheduler extension**: after sending its final report via `agent_send`, the subagent
  calls `agent_kill` immediately to exit cleanly.
- The parent can also stop a subagent early with `job_stop` or ask it to exit via `agent_send`.

## Recursion

Delegate only from the main agent. Every child task starts with `"You are a subagent; do not spawn subagents."`
A task carrying that marker means you are the child: do not spawn further subagents (messaging peers
via `agent_send` is allowed).

## Read-only and restricted children

Always pair `--permissions` with `--reviewer deny` on interactive subagents so out-of-scope calls
fail closed instead of blocking on a hidden modal:

- Read-only survey/review: `--permissions read-only --reviewer deny`
- Scoped edits: `--permissions '{"writableLocations":["src"]}' --reviewer deny`

For a handover file, add its directory to `writableLocations`; the child's own scratchpad is a
different directory.

## Follow-ups

- **While the child is still running or within its 5-minute post-report window**: send follow-up
  instructions directly via `agent_send` (check `agent_list` if unsure whether it is still online).
- **After the child has exited**: start a new `job_start` (`pty: true`) with the exact same
  `--session-id` and `--agent-name` to resume its focused conversation.

```
job_start
  name:    review
  pty:     true
  sandbox: {"dangerouslySkipSandbox": true}
  command: pi --session-id "$PI_SESSION_ID.review" --agent-name review --permissions read-only --reviewer deny "You are a subagent; do not spawn subagents. Report final findings via agent_send, then schedule a 5m agent_kill if schedule_task is available or call agent_kill immediately otherwise. Task: also check the tests."
```

## Parallel and sequential

Issue several `job_start` calls in one message to run children in parallel, giving each a distinct
`name`, `--agent-name`, and `--session-id`. Keep parallel children read-only or editing disjoint
files; otherwise run them one at a time. For staged work, read one verdict before starting the
next.
