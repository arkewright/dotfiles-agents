---
name: pi-docs
description: Locate and read local Pi harness documentation and examples. Use when the user asks about Pi itself, its SDK, extensions, custom tools, themes, skills, prompt templates, TUI, keybindings, custom providers, models, packages, environment variables, MCP servers, or codemode, or before implementing Pi harness changes.
compatibility: Pi
---

# Pi documentation

Read Pi documentation only when the user asks about the Pi harness itself or requests changes to it.

## Locations

- Main documentation: `/usr/lib/node_modules/pi/packages/coding-agent/README.md`
- Additional docs: `/usr/lib/node_modules/pi/packages/coding-agent/docs`
- Examples (extensions, custom tools, SDK): `/usr/lib/node_modules/pi/packages/coding-agent/examples`

Resolve `docs/...` under Additional docs and `examples/...` under Examples, not the current working directory.

## Topic index

| Topic | Path |
| --- | --- |
| Extensions | `docs/extensions.md`, `examples/extensions/` |
| Themes | `docs/themes.md` |
| Skills | `docs/skills.md` |
| Prompt templates | `docs/prompt-templates.md` |
| TUI components | `docs/tui.md` |
| Keybindings | `docs/keybindings.md` |
| SDK integrations | `docs/sdk.md` |
| Custom providers | `docs/custom-provider.md` |
| Adding models | `docs/models.md` |
| Packages | `docs/packages.md` |
| Environment variables | `docs/environment-variables.md` |
| MCP servers | `docs/mcp.md` |
| Codemode scripts & non-LLM models (classifiers, image models) | `docs/codemode.md` |

## Reading rule

Before implementing harness changes, read the relevant docs and examples in full, following related cross-references.
