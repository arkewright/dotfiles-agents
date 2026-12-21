# whisper

Locks a pure new Pi session into permanent zero-scaffolding chat mode via `/whisper`: no system
prompt, no `AGENTS.md` context files, no tool definitions or tool calls, no skills or prompt
templates, and no extension-injected messages — only user/assistant communication is sent to the LLM.

## Behavior

- **Pure new session gate**:
  - `/whisper` succeeds only when the session is idle, `header.parentSession` is unset, and
    `sessionManager.getEntries()` contains zero history entries (`message`, `custom_message`,
    `compaction`, `branch_summary`, `context_edit`, `usage`) anywhere in the session tree.
  - Setup-only entries (`model_change`, `thinking_level_change`, `session_info`, `label`, and
    non-context `custom` entries) are allowed before entering whisper mode.
- **One-way permanence**:
  - Persists `pi.appendEntry("whisper", { enabled: true, activatedAt })` and checks all session
    entries (`getEntries()`) on `session_start` and `session_tree`, so whisper mode remains active
    across `/reload`, `/resume`, `/tree` (including rewinding before the marker), `/fork`, and
    `/btw`.
  - A whisper session can never switch back to normal mode; run `/new` to start a fresh normal
    session.
- **Zero-scaffolding enforcement**:
  - Clears active tools (`pi.setActiveTools([])`) and empties base/run `systemPromptOptions`
    (`SYSTEM.md`, `AGENTS.md`, skills, tool snippets/guidelines, MCP/codemode sections,
    `appendSystemPrompt`, `forceSystemPrompt = ""`) on `/whisper`, `session_start`,
    `before_agent_start`, and `turn_start` (independent of extension load order).
  - Blocks `/skill:*` and file-based prompt-template expansion in `input` and hides them from `/`
    autocomplete suggestions.
  - Blocks all `tool_call` events (`{ block: true, terminate: true }`) and aborts unsolicited
    extension `custom`-message runs (such as `agent-bus` broadcasts).
  - Strips structured `sections` and tool deltas from `system` messages on `message_end` before
    JSONL persistence (so `/context` reports 0 system/tool/memory/skill tokens) and filters
    `context_with_system` to pure user/assistant communication (plus compaction/branch summaries if
    compacted).
- **UI indicator**: displays a `whisper` status badge in the footer while active.

## Commands

| Command | Purpose |
| --- | --- |
| `/whisper` | Permanently enter whisper mode in a pure new session with no history. |

## Verification

```bash
just link
just check
just test
```
