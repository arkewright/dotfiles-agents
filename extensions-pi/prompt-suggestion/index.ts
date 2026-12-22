/**
 * prompt-suggestion extension: suggests the user's next prompt as a dim placeholder
 * in the TUI input box when the agent finishes responding, accepted with Right Arrow.
 *
 * Depends on `utility-model` via `pi.events` (`pi.utility-model:get`) with zero tight coupling.
 * When `utility-model` is absent or unset (`{}`), this extension does nothing.
 */

import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	Key,
	matchesKey,
	renderFakeCursor,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	decorateEditorWithPlaceholder,
	isWrappedEditorFactory,
	markWrappedEditorFactory,
	type DecoratableEditor,
} from "./editor.ts";
import {
	buildSuggestionRequest,
	cleanSuggestionText,
	didLastAssistantFail,
	extractPureConversation,
	UTILITY_MODEL_CHANNEL,
	type BranchEntryLike,
} from "./suggestion.ts";

const SUGGESTION_TIMEOUT_MS = 20_000;

interface UtilityModelLike {
	contextWindow?: number;
	maxTokens?: number;
}

interface ResolvedUtilityModelLite {
	model: UtilityModelLike;
	thinkingLevel: string;
	source: "utility" | "main";
}

interface UtilityModelProviderLite {
	getConfig(): { model?: string; thinkingLevel?: string };
	resolve(
		ctx: ExtensionContext,
		options?: { fallbackToMain?: boolean },
	): ResolvedUtilityModelLite | undefined;
	completeText(
		ctx: ExtensionContext,
		options: {
			systemPrompt?: string;
			prompt: string;
			maxTokens?: number;
			signal?: AbortSignal;
			fallbackToMain?: boolean;
		},
	): Promise<{ text: string; resolved: ResolvedUtilityModelLite } | undefined>;
}

function findUtilityModel(pi: ExtensionAPI): UtilityModelProviderLite | undefined {
	let found: UtilityModelProviderLite | undefined;
	try {
		pi.events?.emit(UTILITY_MODEL_CHANNEL, (provider: UtilityModelProviderLite) => {
			found = provider;
		});
	} catch {
		// Stale ExtensionAPI after /reload or session replacement.
		return undefined;
	}
	return found;
}

function isTuiContext(ctx: ExtensionContext | undefined): ctx is ExtensionContext {
	if (!ctx) return false;
	try {
		return ctx.mode === "tui" && ctx.hasUI !== false;
	} catch {
		return false;
	}
}

function isIdleSafe(ctx: ExtensionContext): boolean {
	try {
		return ctx.isIdle();
	} catch {
		return false;
	}
}

export default function promptSuggestionExtension(pi: ExtensionAPI): void {
	let currentSuggestion: string | undefined;
	let requestVersion = 0;
	let inFlightController: AbortController | undefined;
	let slashCheckTimer: ReturnType<typeof setTimeout> | undefined;
	let installImmediate: ReturnType<typeof setImmediate> | undefined;
	let activeTui: TUI | undefined;
	let activeEditor: DecoratableEditor | undefined;
	let disposed = false;

	function clearSlashCheckTimer(): void {
		if (slashCheckTimer !== undefined) {
			clearTimeout(slashCheckTimer);
			slashCheckTimer = undefined;
		}
	}

	function clearInstallImmediate(): void {
		if (installImmediate !== undefined) {
			clearImmediate(installImmediate);
			installImmediate = undefined;
		}
	}

	function requestRenderSafe(): void {
		try {
			activeTui?.requestRender();
		} catch {
			// TUI may already be disposed during shutdown or session replacement.
		}
	}

	function cancelPendingAndClear(requestRender = true): void {
		requestVersion++;
		clearSlashCheckTimer();
		if (inFlightController) {
			inFlightController.abort();
			inFlightController = undefined;
		}
		const hadSuggestion = currentSuggestion !== undefined;
		currentSuggestion = undefined;
		if (hadSuggestion && requestRender) {
			requestRenderSafe();
		}
	}

	function clearIfUtilityModelUnset(): void {
		if (disposed) return;
		const provider = findUtilityModel(pi);
		let config: { model?: string; thinkingLevel?: string } | undefined;
		try {
			config = provider?.getConfig();
		} catch {
			return;
		}
		if (!config?.model || !config?.thinkingLevel) {
			cancelPendingAndClear();
		}
	}

	function ensureEditorInstalled(ctx: ExtensionContext): void {
		if (disposed || !isTuiContext(ctx)) return;
		let previousFactory: ReturnType<typeof ctx.ui.getEditorComponent>;
		try {
			previousFactory = ctx.ui.getEditorComponent();
		} catch {
			return;
		}
		if (isWrappedEditorFactory(previousFactory)) return;

		const wrappedFactory = markWrappedEditorFactory((tui, editorTheme, keybindings) => {
			activeTui = tui;
			const base: DecoratableEditor = previousFactory
				? previousFactory(tui, editorTheme, keybindings)
				: new CustomEditor(tui, editorTheme, keybindings, { embedWorkingStatus: true });
			activeEditor = base;

			return decorateEditorWithPlaceholder(base, {
				cursorMarker: CURSOR_MARKER,
				renderFakeCursor,
				visibleWidth,
				truncateToWidth,
				wrapLines: wrapTextWithAnsi,
				isRightArrow: (data) => matchesKey(data, Key.right),
				getSuggestion: () => currentSuggestion,
				clearSuggestion: () => {
					currentSuggestion = undefined;
				},
				stylePlaceholder: (text) => {
					try {
						return ctx.ui.theme.fg("dim", text);
					} catch {
						return text;
					}
				},
				requestRender: () => tui.requestRender(),
				getTerminalRows: () => tui.terminal?.rows,
				onTextChange: (text) => {
					if (disposed) return;
					if (text.length > 0 && inFlightController) {
						cancelPendingAndClear(false);
					}
				},
				onSubmit: (text) => {
					if (disposed) return;
					const trimmed = text.trim();
					if (!trimmed) return;
					if (!trimmed.startsWith("/")) {
						cancelPendingAndClear(false);
						return;
					}
					// Slash commands bypass the `input` event; re-check utility-model config on next tick
					// so `/utility-model clear` immediately drops any lingering placeholder.
					clearSlashCheckTimer();
					slashCheckTimer = setTimeout(() => {
						slashCheckTimer = undefined;
						if (disposed) return;
						clearIfUtilityModelUnset();
					}, 0);
					slashCheckTimer.unref?.();
				},
			});
		}, previousFactory);

		try {
			ctx.ui.setEditorComponent(wrappedFactory);
		} catch {
			// Stale context after reload or session replacement.
		}
	}

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		clearInstallImmediate();
		cancelPendingAndClear(false);
		if (!isTuiContext(ctx)) return;
		ensureEditorInstalled(ctx);
		// Re-check after all `session_start` handlers complete in case a sibling
		// extension loaded later in `readdirSync` order (such as `prompt-stash`) replaced the editor.
		queueMicrotask(() => {
			if (disposed) return;
			ensureEditorInstalled(ctx);
		});
		installImmediate = setImmediate(() => {
			installImmediate = undefined;
			if (disposed) return;
			ensureEditorInstalled(ctx);
		});
		installImmediate.unref?.();
	});

	pi.on("resources_discover", (_event, ctx) => {
		if (disposed) return;
		ensureEditorInstalled(ctx);
	});

	pi.on("ui_prompt_end", () => {
		if (disposed) return;
		// Interactive `/utility-model` picker may have cleared the utility model.
		clearIfUtilityModelUnset();
	});

	pi.on("input", (_event, ctx) => {
		if (!isTuiContext(ctx)) return;
		cancelPendingAndClear();
	});

	pi.on("before_agent_start", (_event, ctx) => {
		if (!isTuiContext(ctx)) return;
		cancelPendingAndClear();
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!isTuiContext(ctx)) return;
		cancelPendingAndClear();
	});

	pi.on("session_tree", (_event, ctx) => {
		if (!isTuiContext(ctx)) return;
		cancelPendingAndClear();
	});

	pi.on("session_before_compact", (_event, ctx) => {
		if (!isTuiContext(ctx)) return;
		cancelPendingAndClear();
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!isTuiContext(ctx)) return;
		cancelPendingAndClear();
	});

	pi.on("session_before_switch", (_event, ctx) => {
		if (!isTuiContext(ctx)) return;
		cancelPendingAndClear();
	});

	pi.on("session_before_fork", (_event, ctx) => {
		if (!isTuiContext(ctx)) return;
		cancelPendingAndClear();
	});

	pi.on("session_shutdown", () => {
		disposed = true;
		clearInstallImmediate();
		cancelPendingAndClear(false);
		activeTui = undefined;
		activeEditor = undefined;
	});

	pi.on("agent_settled", (event, ctx) => {
		if (disposed || !isTuiContext(ctx)) return;
		if (event.aborted) {
			cancelPendingAndClear();
			return;
		}

		const provider = findUtilityModel(pi);
		if (!provider) return;
		const config = provider.getConfig();
		if (!config.model || !config.thinkingLevel) return;
		const resolved = provider.resolve(ctx, { fallbackToMain: false });
		if (!resolved || resolved.source !== "utility") return;

		const branch = ctx.sessionManager.getBranch() as readonly BranchEntryLike[];
		if (didLastAssistantFail(branch)) return;
		const turns = extractPureConversation(branch);
		if (turns.length === 0) return;

		const request = buildSuggestionRequest({
			turns,
			currentSystemPrompt: ctx.getSystemPrompt(),
			contextWindow: resolved.model.contextWindow,
			modelMaxTokens: resolved.model.maxTokens,
			thinkingLevel: resolved.thinkingLevel,
		});
		if (!request) return;

		cancelPendingAndClear(false);
		const version = ++requestVersion;
		const controller = new AbortController();
		inFlightController = controller;
		const timer = setTimeout(() => controller.abort(), SUGGESTION_TIMEOUT_MS);
		timer.unref?.();

		void provider
			.completeText(ctx, {
				systemPrompt: request.systemPrompt,
				prompt: request.prompt,
				maxTokens: request.maxTokens,
				signal: controller.signal,
				fallbackToMain: false,
			})
			.then((result) => {
				if (disposed || !result || version !== requestVersion || controller.signal.aborted) return;
				if (!isTuiContext(ctx) || !isIdleSafe(ctx)) return;
				let latestConfig: { model?: string; thinkingLevel?: string };
				try {
					latestConfig = provider.getConfig();
				} catch {
					return;
				}
				if (!latestConfig.model || !latestConfig.thinkingLevel) return;
				const suggestion = cleanSuggestionText(result.text);
				if (!suggestion) return;
				ensureEditorInstalled(ctx);
				if (activeEditor && activeEditor.getText() !== "") return;
				currentSuggestion = suggestion;
				requestRenderSafe();
			})
			.catch(() => {
				// Silent background helper: never interrupt the user on timeout/network failures.
			})
			.finally(() => {
				clearTimeout(timer);
				if (inFlightController === controller) {
					inFlightController = undefined;
				}
			});
	});
}
