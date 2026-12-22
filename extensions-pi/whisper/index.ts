/**
 * whisper extension: permanently locks a pure new session into zero-scaffolding chat mode
 * via `/whisper` — no system prompt, no `AGENTS.md`, no tool definitions or tool calls,
 * no skills or prompt templates, and no extension-injected messages. Only user/assistant
 * communication is sent to the LLM.
 */

import type {
	BuildSystemPromptOptions,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	clearSystemPromptOptions,
	filterWhisperAutocomplete,
	hasSessionHistory,
	hasWhisperEntry,
	matchBlockedSlashExpansion,
	sanitizeWhisperTranscript,
	toEmptySystemMessage,
	WHISPER_CUSTOM_TYPE,
	WHISPER_STATUS_KEY,
	type WhisperRecord,
} from "./whisper.ts";

export {
	clearSystemPromptOptions,
	filterWhisperAutocomplete,
	hasSessionHistory,
	hasWhisperEntry,
	matchBlockedSlashExpansion,
	type SanitizedWhisperTranscript,
	sanitizeWhisperTranscript,
	type SessionEntryLike,
	type SessionHeaderLike,
	type SlashCommandInfoLike,
	toEmptySystemMessage,
	WHISPER_CUSTOM_TYPE,
	WHISPER_STATUS_KEY,
	type WhisperRecord,
} from "./whisper.ts";

const WHISPER_COMMAND = "whisper";
const INTERNAL_SYNC_ARG = "__sync";

export default function whisperExtension(pi: ExtensionAPI): void {
	let active = false;
	let disposed = false;
	let activeRunOptions: BuildSystemPromptOptions | undefined;
	let autocompleteInstalled = false;
	let syncingBaseOptions = false;
	let discoverSyncImmediate: ReturnType<typeof setImmediate> | undefined;

	function clearDiscoverSyncImmediate(): void {
		if (discoverSyncImmediate !== undefined) {
			clearImmediate(discoverSyncImmediate);
			discoverSyncImmediate = undefined;
		}
	}

	function ensureBranchAnchored(ctx: ExtensionContext): void {
		if (!active || disposed) return;
		try {
			if (typeof ctx.sessionManager.getBranch === "function" && !hasWhisperEntry(ctx.sessionManager.getBranch())) {
				pi.appendEntry<WhisperRecord>(WHISPER_CUSTOM_TYPE, {
					enabled: true,
					activatedAt: new Date().toISOString(),
				});
			}
		} catch {
			// Ignore read-only or stale session managers during teardown.
		}
	}

	function enforceNoTools(): boolean {
		if (pi.getActiveTools().length > 0) {
			pi.setActiveTools([]);
			return true;
		}
		return false;
	}

	function resolveWhisperCommandName(): string | undefined {
		try {
			const commands = pi.getCommands();
			const exact = commands.find((cmd) => cmd.source === "extension" && cmd.name === WHISPER_COMMAND);
			if (exact) return exact.name;
			const suffixed = commands.find(
				(cmd) => cmd.source === "extension" && cmd.name.startsWith(`${WHISPER_COMMAND}:`),
			);
			return suffixed?.name;
		} catch {
			return undefined;
		}
	}

	function syncBasePromptOptions(): void {
		if (!active || disposed || syncingBaseOptions) return;
		const cmdName = resolveWhisperCommandName();
		if (!cmdName) return;
		syncingBaseOptions = true;
		try {
			pi.sendUserMessage(`/${cmdName} ${INTERNAL_SYNC_ARG}`, { expandPromptTemplates: true });
		} catch {
			// Stale or unbound runtime during teardown.
			syncingBaseOptions = false;
		}
	}

	function syncStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(
			WHISPER_STATUS_KEY,
			active ? ctx.ui.theme.fg("accent", "whisper") : undefined,
		);
	}

	function installAutocompleteGuard(ctx: ExtensionContext): void {
		if (autocompleteInstalled || ctx.mode !== "tui" || !ctx.hasUI) return;
		autocompleteInstalled = true;
		ctx.ui.addAutocompleteProvider((current) => ({
			...(current.triggerCharacters ? { triggerCharacters: current.triggerCharacters } : {}),
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);
				if (!active || disposed) return suggestions;
				try {
					return filterWhisperAutocomplete(suggestions, pi.getCommands());
				} catch {
					return suggestions;
				}
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
			...(current.shouldTriggerFileCompletion
				? {
						shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number) {
							return current.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol);
						},
					}
				: {}),
		}));
	}

	function syncFromSession(ctx: ExtensionContext): boolean {
		active = hasWhisperEntry(ctx.sessionManager.getEntries());
		if (active) {
			ensureBranchAnchored(ctx);
			enforceNoTools();
			syncBasePromptOptions();
		}
		installAutocompleteGuard(ctx);
		syncStatus(ctx);
		return active;
	}

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		syncingBaseOptions = false;
		clearDiscoverSyncImmediate();
		activeRunOptions = undefined;
		autocompleteInstalled = false;
		syncFromSession(ctx);
	});

	pi.on("resources_discover", (_event, ctx) => {
		if (disposed) return;
		if (active) {
			enforceNoTools();
			syncBasePromptOptions();
			// Re-sync after `extendResourcesFromExtensions` finishes rebuilding `_baseSystemPromptOptions`.
			clearDiscoverSyncImmediate();
			discoverSyncImmediate = setImmediate(() => {
				discoverSyncImmediate = undefined;
				if (!disposed && active) {
					enforceNoTools();
					syncBasePromptOptions();
				}
			});
			discoverSyncImmediate.unref?.();
		}
		syncStatus(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		syncFromSession(ctx);
	});

	pi.on("session_shutdown", () => {
		disposed = true;
		active = false;
		syncingBaseOptions = false;
		clearDiscoverSyncImmediate();
		activeRunOptions = undefined;
		autocompleteInstalled = false;
	});

	pi.on("input", (event, ctx) => {
		if (
			event.source === "extension" &&
			/^\/whisper(?::\d+)?\s+__sync$/.test(event.text.trim())
		) {
			syncingBaseOptions = false;
			return { action: "handled" };
		}
		if (!active && !hasWhisperEntry(ctx.sessionManager.getEntries())) {
			return { action: "continue" };
		}
		active = true;
		const blocked = matchBlockedSlashExpansion(event.text, pi.getCommands());
		if (!blocked) {
			return { action: "continue" };
		}
		if (ctx.hasUI) {
			const label = blocked === "skill" ? "Skills" : "Prompt templates";
			ctx.ui.notify(`${label} are disabled in whisper mode.`, "warning");
		}
		return { action: "handled" };
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!active && hasWhisperEntry(ctx.sessionManager.getEntries())) {
			active = true;
		}
		if (!active) return undefined;

		ensureBranchAnchored(ctx);
		activeRunOptions = event.systemPromptOptions;
		clearSystemPromptOptions(event.systemPromptOptions);
		enforceNoTools();

		if (event.messageType === "custom") {
			ctx.abort();
		}

		return { systemPrompt: "" };
	});

	// Runs after all extensions' before_agent_start handlers (regardless of extension load order)
	// and before each model request.
	pi.on("turn_start", () => {
		if (!active) return;
		if (activeRunOptions) {
			clearSystemPromptOptions(activeRunOptions);
		}
		if (enforceNoTools()) {
			syncBasePromptOptions();
		}
	});

	pi.on("agent_settled", () => {
		activeRunOptions = undefined;
		if (active && enforceNoTools()) {
			syncBasePromptOptions();
		}
	});

	// Strip structured prompt sections and tool deltas before system messages are persisted to JSONL
	// so resumed transcripts and `/context` reflect 0 system/tool/memory/skill tokens.
	pi.on("message_end", (event) => {
		if (!active || event.message.role !== "system") return undefined;
		return {
			message: toEmptySystemMessage(event.message.timestamp),
		};
	});

	pi.on("context_with_system", (event, ctx) => {
		if (!active) return undefined;
		if (activeRunOptions) {
			clearSystemPromptOptions(activeRunOptions);
		}
		if (enforceNoTools()) {
			syncBasePromptOptions();
		}

		const sanitized = sanitizeWhisperTranscript(event.messages);
		if (sanitized.conversationCount === 0 || sanitized.endsWithAssistant) {
			ctx.abort();
		}
		return { messages: sanitized.messages };
	});

	pi.on("tool_call", () => {
		if (!active) return undefined;
		return {
			block: true,
			reason: "Tools are disabled in whisper mode.",
			terminate: true,
		};
	});

	pi.registerCommand(WHISPER_COMMAND, {
		description: "Enter permanent whisper mode (pure new session only: no system prompt, AGENTS.md, tools, or skills)",
		handler: async (args, ctx) => {
			if (!active && hasWhisperEntry(ctx.sessionManager.getEntries())) {
				active = true;
			}

			if (args.trim() === INTERNAL_SYNC_ARG) {
				syncingBaseOptions = false;
				if (active && !disposed) {
					enforceNoTools();
					clearSystemPromptOptions(ctx.getSystemPromptOptions());
					syncStatus(ctx);
				}
				return;
			}

			if (active) {
				enforceNoTools();
				clearSystemPromptOptions(ctx.getSystemPromptOptions());
				syncStatus(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify(
						"Whisper mode is permanent for this session. Run /new to start a normal session.",
						"warning",
					);
				}
				return;
			}

			if (args.trim().length > 0) {
				if (ctx.hasUI) {
					ctx.ui.notify("Usage: /whisper", "warning");
				}
				return;
			}

			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				if (ctx.hasUI) {
					ctx.ui.notify("Cannot enter whisper mode while the session is busy.", "warning");
				}
				return;
			}

			if (hasSessionHistory(ctx.sessionManager.getEntries(), ctx.sessionManager.getHeader())) {
				if (ctx.hasUI) {
					ctx.ui.notify(
						"Cannot enter whisper mode: session already has history. Run /new first.",
						"warning",
					);
				}
				return;
			}

			active = true;
			pi.appendEntry<WhisperRecord>(WHISPER_CUSTOM_TYPE, {
				enabled: true,
				activatedAt: new Date().toISOString(),
			});
			pi.setActiveTools([]);
			clearSystemPromptOptions(ctx.getSystemPromptOptions());
			installAutocompleteGuard(ctx);
			syncStatus(ctx);

			if (ctx.hasUI) {
				ctx.ui.notify(
					"Whisper mode enabled (no system prompt, AGENTS.md, tools, or skills; permanent for this session).",
					"info",
				);
			}
		},
	});
}
