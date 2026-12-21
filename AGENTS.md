# Project Notes

## Purpose

This repository is a customized personal collection of agent skills, Pi extensions, and global behavior rules derived from [https://github.com/archibate/agent-skills](https://github.com/archibate/agent-skills).

- Upstream Git history and unused components are removed so local customizations can be maintained independently.
- Adopted upstream components are selectively synced from upstream commit history.

## Upstream Sync Baseline

- Upstream repository: [https://github.com/archibate/agent-skills](https://github.com/archibate/agent-skills)
- Branch: `master`
- `synced_commit`: `4b4b593a79b163be2e27fbc8bc489383dacaa0f8` (2026-12-09, `web-fetch: route site-specific escalations to the computer-use private browser instead of chrome-cdp`)

## Path Mapping & Local Customizations

Root `AGENTS.md` documents this repository and is separate from the global agent rules file:

| Upstream Path | Local Path | Sync Strategy |
| --- | --- | --- |
| `AGENTS.md` | `AGENTS/AGENTS.md` | Merge by diff; preserve local customizations |
| `skills/*`, `skills-pi/*`, `extensions-pi/*` | Same | Sync existing local items; merge by diff if customized; skip dropped items |
| `LICENSE` | `LICENSE` | Sync directly |
| — | `AGENTS.md` (this file) | Repository maintenance guide; never overwrite from upstream |

Locally customized files (update as local edits are added or removed):
- `AGENTS/AGENTS.md`:
  - Changed the first rule under `## Communication` to default to minimalist replies unless the user includes `fu` in the request.
  - Appended `## Behavior Contract` (`ro`/`rw`/`yolo` automation levels, documentation/command/plaintext-password rules, and Markdown link formatting rule).
- `extensions-pi/jobs/`:
  - `tmux-runner.mjs` + `jobs.ts`: run every background job in a tmux window (reusing the active tmux session when Pi already runs in tmux and following live session renames, or one shared per-Pi session otherwise; windows close on exit with per-window `remain-on-exit off`, `allow-set-title off`, and synced `window_name` + `pane_title`), support `pty: true` native tmux PTY mode (including `stdin` `commandTransport` shells), propagate `PI_JOB_ID`/`PI_JOB_DIR` and watch `<dir>/name` to keep `job.name` strictly synced with tmux window name, add `job.rename()`, and chain large finite timeouts to avoid 32-bit `setTimeout` overflow.
  - `index.ts` + `renderers.ts`: add `pty` option to `job_start`, add `job_rename` tool, `/jobs copy` and `/jobs rename`, `belowEditor` TUI widget highlighting live tmux job counts and click-to-copy `tmux attach` command (with stale-context and secondary in-process `/btw` session guards), `agent-bus` env propagation and `pi.agent-bus:renamed` sync (capturing `PI_JOB_DIR` once per primary Pi process so grandchild commands cannot clobber parent job names), dynamic `job_watch` rename labels, and async job naming via `utility-model` (max 20 words, direct-instruction system prompt without persona framing; keeps random hex string when `utility-model` is absent or unset).
  - `justfile`, `README.md`, `tests/*`: isolated `-L` tmux testing, PTY mode, `$PI_JOB_DIR/name` sync, TUI widget, and `utility-model` integration coverage.
- `extensions-pi/sandbox/`:
  - `subagent.ts` + `tests/subagent.test.mjs`: accept `--agent-name` / `--agent-bus` / `--utility-model` / `--utility-thinking` and bounded interactive `pi` subagent launches requiring explicit `--permissions` + `--reviewer deny`.
  - `permissions.ts` + `tests/permissions.test.mjs`: allow session-control tools (`job_rename`, `agent_list`, `agent_send`, `agent_rename`, `agent_kill`, `list_scheduled_tasks`, `cancel_scheduled_task`, and session-scoped non-shell `schedule_task`) under `read-only` while continuing to review/deny shell or global/cwd scheduled tasks.
  - `sandbox.ts`, `marks.ts`, `justfile`, `tests/integration.test.mjs`, `tests/sandbox.test.mjs`: fall back to `/tmp/pi-sandbox-<uid>` when `XDG_RUNTIME_DIR`/`TMPDIR` would exceed Unix `sun_path` limits, support Pi 1.10+ `"env"` `ShellConfig.commandTransport` and `readonly` TUI render arrays, support `/usr/lib/node_modules/pi` in `justfile`, and isolate `PI_JOBS_TMUX_SOCKET` in integration tests.
- `skills-pi/pi-subagents/`:
  - `SKILL.md`: unified on interactive `pi` subagents via `job_start(pty: true)` + `--no-session` default + `agent-bus` (`agent_send`, `agent_rename`, `agent_kill`) with 5-minute scheduled exit when a scheduler extension (`schedule_task`) is loaded.
- `examples/config/pi.settings.json`:
  - Personal Pi settings (`~/.pi/agent/settings.json`), installed by `install.sh --pi` / `--only-pi`; never overwrite from upstream.
- `extensions-pi/subagent-cost/`:
  - `ledger.ts`: walk up to nearest existing ancestor in `sessionPath()` and safely create missing parent session directories in `prepareDirectory()` for Pi 1.10+ lazy session directory creation.
  - `index.ts`: replaced exact `ADAPTER_VERSIONS` check with `isSupportedPiVersion()` allowing legacy `1.0.4`/`1.1.0`/`1.2.0` and all versions `>=1.10.0`, and support `--no-session` child subagent spend attribution via `SessionManager`-scoped synthetic identities when `PI_SUBAGENT_PARENT_SESSION_FILE` is set.
  - `README.md`, `tests/*`: added self-contained `tests/pi-loader.mjs`, `--no-session` child attribution coverage, `PI_JOBS_TMUX_SOCKET` isolation, and optional `rmb-cost` loading so tests run without dropped `rmb-cost`.
- `extensions-pi/btw/`:
  - `index.ts`: accept `readonly string[]` from Pi 1.10+ `pi.getActiveTools()`.
- `extensions-pi/context/`:
  - `index.ts`: replace floating overlay modal with an inline editor-slot dock panel (`ctx.ui.custom` without `overlay: true`, framed with `DynamicBorder`) for `/context` and a TUI-only message-panel custom entry (`pi.registerEntryRenderer` + `pi.appendEntry`, 0 LLM tokens, ephemeral in-memory snapshot) for `/context all` / `[a]` / sub-filters; render a 20×10 (`⛀`/`⛁`/`⛶`/`⛝`) wafer grid with side-by-side category breakdown, account for `compaction.reserveTokens` / `modelOverrides` / `enabled` autocompact buffer and `<threshold> / <window>` auto-compact window, replay `SystemMessage` patches accurately (separating `<mcp_servers>` / `<codemode>` MCP instructions and respecting `hiddenTools` & `disableModelInvocation`), and render `├`/`└` tree sections (`MCP tools · /mcp`, `System tools`, `Memory files`, `Skills` grouped by `SourceInfo`, and `Messages`).
  - `README.md`, `tests/*`: add `tests/pi-loader.mjs` and unit/UI coverage in `tests/context.test.mjs`.
- `extensions-pi/rewind/`:
  - `index.ts` + `tests/integration.test.mjs`: guard per-`sessionId` ownership in-process so a secondary `/btw` side session sharing `mainSessionId` never runs `blobs.gc()` on the live main session's unsettled or sibling-branch file checkpoints; updated integration test for Pi 1.10+ `emitBeforeAgentStart`.
- `extensions-pi/scratchpad/`:
  - `tests/integration.test.mjs`: isolate `PI_JOBS_TMUX_SOCKET` and update `emitBeforeAgentStart` calls for Pi 1.10+.
- `extensions-pi/session-time/`:
  - `README.md` + `tests/session-time.test.mjs`: make `rmb-cost` optional so tests run standalone in USD when `rmb-cost` is dropped, and resolve `@earendil-works/pi-ai` portably.

Local-only components (not from upstream; leave untouched during sync):
- `README.md`: repository overview tailored to this personal collection (do not overwrite from upstream).
- `AGENTS/SYSTEM.md`: custom Pi system prompt (with `<docs>` extracted into `skills-pi/pi-docs`).
- `skills-pi/pi-docs/`: Pi-only skill for locating and reading local Pi harness documentation and examples.
- `extensions-pi/utility-model/`: Pi extension configuring a helper model and thinking level (`~/.pi/agent/utility-model.json`) discovered by other extensions over `pi.events` (`pi.utility-model:get`).
- `extensions-pi/prompt-suggestion/`: Pi extension suggesting the user's next prompt as a dim placeholder in the TUI input box (accepted with Right Arrow) via `utility-model` on `agent_settled`, using pure user/assistant conversation history, a direct-instruction system prompt followed by the active system prompt, tail-retaining context truncation, and load-order-independent composition with `prompt-stash`.
- `extensions-pi/recap/`: Pi extension summarizing pure user/assistant session conversation via `utility-model` (`fallbackToMain: false`, direct imperative system prompt + `<current_system_prompt>`, tail-retaining context truncation) into a session name (embedded on the input box's right top border with animated `⠹ Recaping` placeholder) and multiline-wrapped description (`ctrl+o desc (off|on)` toggle and search on `/resume`, auto-triggered on first/next unrecapped user instruction or `/recap`).
- `extensions-pi/agent-bus/`: Pi extension providing zero-daemon cross-agent messaging (`agent_list`, `agent_send`, `agent_rename`, `agent_kill`, `/agents`) over a shared local maildir bus with compaction/tree-safe queuing and `pi.agent-bus:renamed` sync events.
- `extensions-pi/whisper/`: Pi extension permanently locking a pure new session (with no history) into zero-scaffolding chat mode via `/whisper` — stripping system prompts, `AGENTS.md`, tool definitions/calls, skills, prompt templates, and extension-injected messages so only user/assistant communication reaches the LLM.
- `install.sh`: custom installer (default `~/.agents/skills`, optional Pi `skills-pi/*` + `extensions-pi/*` + `AGENTS/*` + `examples/config/pi.settings.json`, direct overwrite with warning and no backups); never overwrite with upstream `install.sh`.

## Scope Changes & Keeping AGENTS.md Updated

Adopted and dropped components are not fixed: currently dropped items may be re-adopted later, and currently retained items may be removed later. Update this file whenever repository scope or customizations change:

- **Removing a retained upstream component**: add its path to `Dropped Upstream Components` (and remove any entry under `Locally customized files`) so future syncs skip it.
- **Re-adopting a dropped upstream component**: restore it from upstream at `synced_commit` (or sync the repository to upstream `HEAD` together so `synced_commit` stays a single baseline), remove it from `Dropped Upstream Components`, and update `Path Mapping` if a new top-level directory is introduced.
- **Customizing an adopted component or adding a local-only component**: record it under `Path Mapping & Local Customizations` so future syncs merge or leave it untouched instead of overwriting.

## Sync Procedure

When syncing updates from upstream:

1. List upstream commits since `synced_commit`:
   ```bash
   gh api repos/archibate/agent-skills/compare/<synced_commit>...master \
     --jq '.commits[] | "\(.sha[0:10]) \(.commit.committer.date) \(.commit.message | split("\n")[0])"'
   ```
   To inspect full diffs, sync files, or handle a large commit range, clone upstream into a temporary directory and run:
   ```bash
   git log <synced_commit>..HEAD --stat
   git diff <synced_commit>..HEAD -- <path>
   ```
2. Handle each changed path by category:
   - **Dropped paths** (listed below): skip.
   - **Adopted, uncustomized paths**: apply the upstream changes directly.
   - **Adopted, locally customized paths** (including upstream `AGENTS.md` → `AGENTS/AGENTS.md` and any future customized skills or extensions): review the upstream diff and merge manually while preserving local customizations; do not overwrite the whole file.
   - **Newly added upstream skills or extensions** (absent locally and not in the dropped list): summarize them for the user to decide whether to adopt or add to the dropped list.
3. Update `synced_commit` and its date under "Upstream Sync Baseline", and keep `Path Mapping & Local Customizations` and `Dropped Upstream Components` in sync with any scope changes.

## Dropped Upstream Components

Currently excluded paths when syncing from upstream (remove an entry if re-adopted; add entries when dropping retained components):

- Repository metadata & CI: `.git/`, `.gitignore`, `.gitattributes`, `.github/` (previously `workflows/installer.yml`)
- Upstream docs & installer: `README.md`, `install.sh`, `installer/`
- Upstream examples, tests, & tools: `examples/` (except locally customized `examples/config/pi.settings.json`), `tests/`, `tools/` (`tools/codex-quota`)
- Codex-specific skills: `skills-codex/` (`monitor-wakeup`)
- Pi extensions under `extensions-pi/`:
  - `advisor` (tool-free advisor model review)
  - `end-key` (fullscreen `End` key remapping)
  - `koozhan` (Koozhan provider discovery and billing)
  - `ofox` (Ofox provider discovery)
  - `plan-mode` (Pi read-only planning mode)
  - `rmb-cost` (USD-to-RMB cost display)
