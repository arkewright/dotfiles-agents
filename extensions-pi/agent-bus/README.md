# agent-bus

Zero-daemon cross-agent messaging for Pi over a shared local maildir bus. No tmux coupling, no
spawn tool, and zero footer status footprint.

## Bus & naming

- Storage root: `$XDG_RUNTIME_DIR/pi-agent-bus/<bus>/` (`0700`), falling back to
  `$TMPDIR/pi-agent-bus-<uid>/<bus>/` when `XDG_RUNTIME_DIR` is unset.
- Default bus: `"default"` (all Pi instances for the same user share one bus by default; switch
  rooms with `--agent-bus <name>`, `PI_AGENT_BUS`, or `/agents bus <name>`).
- Default agent name: current working directory formatted with `~` when inside `$HOME` (e.g.
  `~/dev/agent-skills`, `~` in home), keeping `/` as `/` and paths outside `$HOME` verbatim.
  Collisions append `#2`, `#3`, etc. Override with `--agent-name <name>`, `PI_AGENT_NAME`, or
  `/agents name <name>`.
- Peer files (`peers/<encoded>.json`) are claimed atomically with `O_CREAT|O_EXCL`. Dead peers
  (`kill(pid, 0)` → `ESRCH`) are reaped automatically.

## Compaction & reload safety

- While a recipient is compacting (`session_before_compact` → `session_compact` /
  `session_compact_failed`) or navigating the session tree (`session_before_tree` → `session_tree`),
  inbox draining pauses so incoming messages stay safely queued on disk instead of racing with
  compaction. `agent_send` succeeds immediately and notes that the recipient is compacting.
- Once compaction or tree navigation completes, queued messages drain in FIFO order into the new
  context via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })`.
- Across `/reload`, `/new`, `/resume`, and `/fork`, the claimed agent name is preserved while inbox
  delivery pauses until the next `session_start`.

## Tools & commands

| Tool / Command | Purpose |
| --- | --- |
| `agent_list` | List live peers on the current bus (`status`: `idle` / `busy` / `compacting`, cwd, model). |
| `agent_send` | Send a message to a named peer or `"*"` broadcast (per-pair rate limit: 10/60s, configurable via `PI_AGENT_BUS_RATE_LIMIT`, `0` disables). |
| `agent_rename` | Atomically rename **this** agent on the bus (migrates unread mail and emits `pi.agent-bus:renamed` so sibling extensions stay in sync without tight coupling). |
| `agent_kill` | Gracefully shut down **this** Pi process itself (unregisters from the bus immediately and calls `ctx.shutdown()`). |
| `/agents` | List bus, own name, and live peers. |
| `/agents name <newName>` | Atomically rename self and migrate unread mail. |
| `/agents bus <busName>` | Switch to another bus room. |
| `/agents send <peer\|*> <msg>` | Send a message manually. |

## Verification

```bash
just link
just check
just test
```
