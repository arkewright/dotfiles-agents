# recap

Summarizes a Pi session's pure user/assistant conversation into a concise session **name** and
**description** using [`utility-model`](../utility-model).

## Behavior

- **Strict `utility-model` gate**: probes `pi.utility-model:get` with `fallbackToMain: false`. When
  `utility-model` is not loaded, unset (`{}`), or unavailable, `recap` does nothing (never falls
  back to the main model). Secondary in-process sessions (such as `/btw`) stay inert.
- **Triggers**:
  - **Auto**: runs asynchronously in the background after the first/next non-empty user instruction
    is persisted in any session that does not yet have a `recap` entry (including resumed
    unrecapped sessions on their next user instruction).
  - **Manual**: `/recap` re-summarizes the active branch conversation on demand, superseding any
    earlier in-flight request.
- **Pure conversation & tail retention**:
  - Extracts only `user` and `assistant` `text` blocks from `sessionManager.getBranch()` (honoring
    `context_edit` entries while excluding `thinking`, `toolCall`, `toolResult`, images, bash,
    compaction/branch summaries, and custom/system entries).
  - Uses a direct imperative system prompt (no `"You are ..."` persona framing) followed by the
    active session system prompt (`<current_system_prompt>${ctx.getSystemPrompt()}</current_system_prompt>`).
  - Fits to `resolved.model.contextWindow`: retains `<conversation>` from the **end** (keeping the
    most recent turns and tail-slicing an oversized boundary turn).
- **Persistence**:
  - Session name is saved via `pi.setSessionName(name)` (`session_info`), keeping native Pi
    surfaces (`pi -r`, `/session`, footer, terminal title) in sync.
  - Description is saved via `pi.appendEntry("recap", { name, description, updatedAt })` (0 LLM
    context tokens).

## UI surfaces

- **Input box right top border**: composes on `ctx.ui.getEditorComponent()` (preserving sibling
  custom editors such as `prompt-stash` `Ctrl+S` regardless of load order) to render
  `── … ──── ⠹ Recaping ──` while summarizing and `── … ──── <name> ──` once named, without
  colliding with the left working indicator or centered `↑ N more` scroll label.
- **`/resume` page**: intercepts `/resume` and `app.session.resume` to open an enhanced session
  selector with a `ctrl+o desc (off|on)` option (default `off`). Toggling `desc (on)` displays each
  session's recap description word-wrapped across multiple lines underneath its row (with
  line-budgeted viewport scrolling); search also matches descriptions.

## Commands

| Command / Key | Purpose |
| --- | --- |
| `/recap` | Summarize or re-summarize the active branch into a session name and description. |
| `/resume` | Open the session selector with `name` and `ctrl+o desc (off\|on)` description toggle. |

## Verification

```bash
just link
just check
just test
```
