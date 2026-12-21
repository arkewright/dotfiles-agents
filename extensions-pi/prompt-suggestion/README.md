# prompt-suggestion

Suggests the user's next prompt as a dim placeholder in Pi's TUI input box after the agent finishes
responding. Press **Right Arrow** (`→`) while the input box is empty to accept the suggestion into
the editor.

## Behavior

- **Requires configured [`utility-model`](../utility-model)**: discovers `utility-model` over
  `pi.events` (`pi.utility-model:get`) with `{ fallbackToMain: false }`. When `utility-model` is not
  installed, unset (`{}`), or unavailable, `prompt-suggestion` does nothing.
- **Interactive TUI only**: runs only when `ctx.mode === "tui"`, leaving `-p`, JSON, RPC, and `/btw`
  side sessions untouched.
- **Pure conversation context**: when `agent_settled` fires after a non-aborted response, extracts
  only `user` text instructions (collapsing expanded `<skill>` blocks back to `/skill:<name>`) and
  completed `assistant` text responses from the active branch (honoring `context_edit`), excluding
  tool calls, tool results, thinking blocks, images, custom messages, `!` bash outputs, and
  summaries.
- **Direct-instruction system prompt**: sends a direct imperative instruction without `"You are ..."`
  persona framing, followed by the active session system prompt (`<system_prompt>...</system_prompt>`).
- **Tail-retaining truncation**: estimates UTF-8 byte-safe token usage against the utility model's
  `contextWindow`; when the conversation exceeds the budget, retains messages from the end and
  truncates earlier content.
- **Composable editor decoration**: wraps `ctx.ui.getEditorComponent()` across `session_start` and
  `resources_discover` so sibling editor extensions such as [`prompt-stash`](../prompt-stash)
  (`Ctrl+S`) continue to work regardless of extension load order.

## Verification

```bash
just link
just check
just test
```
