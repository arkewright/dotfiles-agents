# context

`/context` visualizes how the model's context window is used:

- `/context` opens an inline bottom-dock panel in Pi's editor slot (framed with
  top/bottom borders, matching `/usage`), without opening a floating overlay.
- `/context all` (plus `/context tools|skills|files|messages`, or pressing `a`
  inside `/context`) renders a TUI-only entry directly in Pi's scrollable
  message panel via `pi.registerEntryRenderer` + `pi.appendEntry` — never sent
  to the LLM (0 context tokens), hidden in `/tree`, and ephemeral in memory.

The overview displays a 20×10 (200-cell, 0.5%/cell) wafer grid paired with a
category breakdown:

- `⛀` (`<0.25%`) / `⛁` (`>=0.25%`): System prompt, System tools, MCP server
  instructions (`<mcp_servers>` / `<codemode>`), MCP tools (active/declared),
  Memory files (`AGENTS.md` / `CLAUDE.md`), Skills, and Messages. Empty
  categories are omitted.
- `⛶`: Free space (`window - used - autocompactBuffer`).
- `⛝`: Autocompact buffer (`compaction.reserveTokens`, respecting per-model
  `compaction.modelOverrides` and `compaction.enabled`).
- `Auto-compact window: <threshold> / <window> tokens` and a summary counts
  strip (`tools · MCP tools · memory files · skills`).

## Usage

```text
/context             overview grid, categories, auto-compact window, and counts
/context all         expand all tree sections (aliases: verbose, -v)
/context tools       expand MCP tools, System tools, and per-tool call/result totals
/context skills      expand skills grouped by source (User, Project, Package, Built-in)
/context files       expand memory / project context files (alias: memory)
/context messages    expand conversation message tree
```

Inside the `/context` dock panel:
- `a` / `Tab`: close dock and emit `/context all` into the message panel
- `q` / `Esc` / `Enter` / `Ctrl+C`: close

## Counting

- Total used tokens come from `ctx.getContextUsage()` (or raw `estimateTokens`
  estimates immediately after compaction while usage is pending).
- Transcript `SystemMessage` entries are replayed in order (section replacements
  and `null` deletions), matching Pi's `getCurrentSystemMessage()`.
- Categories use Pi's `chars/4` estimator (`estimateTokens`) and reconcile
  recursively to the used total. Undeclared `codemode` and unloaded `deferred`
  MCP tools report `0 tokens` in `MCP tools · /mcp`, and skills with
  `disableModelInvocation` report `0 tokens`.

## Tests

```bash
node --import ./tests/pi-loader.mjs --test tests/context.test.mjs
```
