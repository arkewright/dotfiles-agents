# jobs

Explicit background jobs for pi running inside tmux, with the filesystem as the API. Replaces the
old `background` extension's auto-backgrounding.

`bash` stays foreground and timeout-gated, with no hidden second mode. This extension
(1) injects a default timeout when the model omits one, so a forgotten long command cannot hang
forever, (2) appends a `job_start` hint when that timeout fires, (3) runs every job in a tmux
window so you can attach and watch live output at any time, (4) highlights live tmux job counts and
a click-to-copy `tmux attach` command in the TUI, and (5) holds one-shot (print/JSON) runs open
while jobs are pending, nudging the agent on a per-job liveness backoff so a job that never exits
surfaces for a heal-or-kill decision instead of hanging the run.

Default to `bash` with a timeout of at most 120 seconds, including commands of uncertain duration.
Use `job_start` when expected runtime exceeds 120 seconds (2 minutes), is indefinite (e.g. a
server), or you would otherwise choose a Bash timeout above 120 seconds. Also use jobs for work
that genuinely needs longer after a Bash timeout, or intentional background/concurrent tasks of
any duration while the agent continues other work or monitors progress. Omit `timeout` for an
indefinite job (large finite timeouts above Node's 24.8-day 32-bit timer limit are also chained
safely). Prefer managed jobs over bare `bash &`: completion notifications reach the working agent
or wake it after its turn ends.

When the [sandbox](../sandbox) extension is loaded and enabled, jobs run in its sandbox and
`job_start` takes the same `sandbox` declaration as `bash`; otherwise jobs run unsandboxed. The
sandbox's default policy forbids signalling host processes, so jobs are stopped with `job_stop`,
which signals the job's process group from pi itself.

## tmux sessions & naming

- **Already inside tmux (`$TMUX` set)**: reuses the current tmux session that Pi is running in
  instead of creating a new session. Each job opens a detached window (`new-window -d`) with
  per-window options (`automatic-rename off`, `allow-rename off`, `allow-set-title off`) and syncs
  both `window_name` and `pane_title` so your own windows are untouched. On Pi exit, only job windows
  created by this Pi are removed — your tmux session is never killed.
- **Outside tmux (`$TMUX` unset)**: lazily creates one dedicated session (`pi-jobs-<shortId>`) per
  Pi instance; all jobs started by this agent run as separate windows in that single session. On Pi
  exit, that session is torn down.
- **Job name == tmux window name**: every job's `name` and its tmux window name are kept strictly
  identical. If `job_start` omits `name`, the job starts immediately with a random 8-char hex name;
  if [utility-model](../utility-model) is installed and configured (not unset), it asynchronously
  generates a concise title (at most 20 words, using a direct-instruction system prompt without
  persona framing) and renames both `job.name` and the tmux window. If `utility-model` is absent or
  unset, the random name is kept. Names can be updated anytime via `job_rename` or
  `/jobs rename <id> <name>`, and child Pi subagents automatically sync their `agent_rename`
  updates through `$PI_JOB_DIR/name` so `agent name === job name === tmux window name`.
- **Interactive PTY mode (`pty: true`)**: pass `pty: true` to `job_start` when launching interactive
  TUI commands (such as `pi` subagents) that need the tmux pane's native controlling TTY. When
  [agent-bus](../agent-bus) is loaded, `job_start` automatically propagates `PI_AGENT_BUS` and
  `PI_AGENT_PARENT` into the child environment.
- **TUI widget**: displays a highlighted single-line bar below the editor (`● tmux jobs: N running`
  and `tmux attach -t <session>`) whenever jobs exist. Left-clicking copies the attach command to
  the clipboard via Pi's `copyToClipboard()`; the plain command text is also drag-selectable.

## Tools

Four tools are declared; everything else is the job's files on disk, read with bash.

| Tool | Purpose |
|---|---|
| `job_start` | Run a command in a background tmux window; notifies on exit and returns the job's directory. |
| `job_watch` | Deliver matching stdout lines as messages instead of polling (needs the live runtime). |
| `job_stop` | Signal a job's process group (default SIGTERM) and report its status. |
| `job_rename` | Update a job's name and its tmux window name together. |

Tools render with `job start`, `job watch`, `job stop`, and `job rename` headers, followed by muted
metadata. Watch and stop show the job ID and its quoted name when known, matching notifications.
Start commands appear on a separate `$ command` line; an enabled sandbox adds its access badge.
Results show a compact `→ outcome`; expanding reveals the original result text and details.
Notifications show the status and last five visual log lines when collapsed. In fullscreen mode,
left-click a notification to expand or collapse it; the regular tool-output expansion toggle also
works. The agent still receives all notification text.

`/jobs` lists jobs along with the tmux session and attach command; `/jobs copy` copies the attach
command to the clipboard; `/jobs rename <id> <name>` renames a job and its tmux window.

## The job directory

Each job gets an owner-only (0700) directory at `$XDG_RUNTIME_DIR/pi-jobs/<id>/`:

| File | Contents |
|---|---|
| `command` | the command line |
| `stdout` | stdout (cleanly separated from stderr and mirrored live to the tmux pane) |
| `stderr` | stderr (mirrored live to the tmux pane) |
| `status` | status, written once the job finishes |
| `pgid` | process group |
| `started` | ISO 8601 start time |
| `name` | current job / tmux window name |
| `tmux` | `<session>\t<windowId>` |

The root sits inside `$XDG_RUNTIME_DIR`, which the system already creates per-user, owner-only,
and clears at logout, so job output is private by inheritance and the root needs no
sticky/world-writable mode. Only the `pi-jobs` root and each `<id>/` are created `0700`; an existing
symlink or foreign owner is rejected. Where `XDG_RUNTIME_DIR` is unset (macOS, minimal containers),
the root falls back to a uid-scoped `$TMPDIR/pi-jobs-<uid>`.

## Behavior

- Persistent sessions pass `PI_SUBAGENT_PARENT_SESSION_FILE` to jobs so child Pi
  processes can self-register with the optional [subagent-cost](../subagent-cost) extension.
  In-memory sessions clear this attribution, including any inherited value.
- Every job runs in its own detached process group spawned by `tmux-runner.mjs` inside a tmux
  window; the jobs root is resolved per call from `$XDG_RUNTIME_DIR`, independent of `TMPDIR` and
  the scratchpad. `PI_JOBS_TMUX_SOCKET` can isolate tmux commands to a private `-L` socket (used by
  tests).
- The process-global registry lives on `globalThis`, so live jobs and their tmux session survive
  `/reload`; the newest extension load owns notification delivery and TUI updates.
- Completion is delivered with `pi.sendMessage({triggerTurn: true, deliverAs: "steer"})`, so it
  arrives while the agent keeps working or wakes it after the turn ends. In one-shot modes
  (print/JSON) the run holds before settling while jobs are pending, so completion is delivered as
  a continuation turn instead of being lost to process exit.
- `bash` default timeout: `PI_JOBS_BASH_TIMEOUT_SECONDS` (default 120, `0` disables).
- Liveness heartbeats: `PI_JOBS_HEARTBEAT_SECONDS` sets the base (default 120, `0` disables) in
  one-shot modes, doubling per job up to 1 h.

## Verification

```bash
just link
just check
just test
```
