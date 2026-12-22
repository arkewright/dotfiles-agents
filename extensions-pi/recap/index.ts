/**
 * recap extension: summarizes a session's pure user/assistant conversation into a concise
 * session name and description using the configured `utility-model`.
 *
 * - Does nothing when `utility-model` is absent, unset, or unavailable (`fallbackToMain: false`).
 * - Auto-triggers on the first/next non-empty user instruction when the session has no recap yet.
 * - Re-summarizes anytime via `/recap`.
 * - Embeds the session name (or animated `"⠹ Recaping"` while running) on the input box's right
 *   top border, composing cleanly with other custom editors such as `prompt-stash`.
 * - Enhances `/resume` with a `ctrl+o desc (off|on)` option (default `off`) and description search.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecapEditorController } from "./editor.ts";
import {
	buildRecapRequest,
	extractPureConversation,
	findLatestUserTurn,
	hasRecapEntry,
	parseRecapResponse,
	RECAP_CUSTOM_TYPE,
	RecapDescriptionCache,
	type RecapRecord,
} from "./recap.ts";
import { openRecapResumeSelector } from "./resume-selector.ts";

export {
	compositeRightTopBorder,
	createRecapEditorController,
	RECAP_PLACEHOLDER_TEXT,
	RECAP_SPINNER_FRAMES,
	RECAP_SPINNER_INTERVAL_MS,
} from "./editor.ts";
export {
	buildRecapRequest,
	type ConversationTurn,
	estimateTokens,
	extractPureConversation,
	extractPureTextFromContent,
	findLatestUserTurn,
	getLatestRecap,
	hasRecapEntry,
	parseRecapResponse,
	RECAP_CUSTOM_TYPE,
	RECAP_IMPERATIVE_PROMPT,
	RecapDescriptionCache,
	type RecapRecord,
	readRecapDescriptionFromFile,
	retainConversationFromEnd,
	sanitizeDescription,
	sanitizeSingleLine,
	sliceTextFromEndToTokenBudget,
} from "./recap.ts";
export {
	filterAndSortSessions,
	openRecapResumeSelector,
	type RecapSessionInfo,
	RecapSessionList,
	RecapSessionSelectorComponent,
} from "./resume-selector.ts";

/** Synchronous discovery channel of `extensions-pi/utility-model`. */
const UTILITY_MODEL_CHANNEL = "pi.utility-model:get";
const RECAP_COMMAND = "recap";
const INTERNAL_RESUME_ARG = "__resume";
const RECAP_TIMEOUT_MS = 60_000;

interface ResolvedUtilityModelLite {
	model: Model<Api>;
	thinkingLevel: string;
	source: "utility" | "main";
}

interface UtilityModelProviderLite {
	getConfig(): { model?: string; thinkingLevel?: string };
	resolve(ctx: ExtensionContext, options?: { fallbackToMain?: boolean }): ResolvedUtilityModelLite | undefined;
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

interface OwnerSlot {
	id: symbol;
	isAlive: () => boolean;
}

/** Tracks the primary session runtime in-process so secondary `/btw` forks stay inert across reloads. */
function getOwnerRegistry(): { current?: OwnerSlot } {
	const holder = globalThis as { __piRecapOwnerRegistry?: { current?: OwnerSlot } };
	if (!holder.__piRecapOwnerRegistry) {
		holder.__piRecapOwnerRegistry = {};
	}
	return holder.__piRecapOwnerRegistry;
}

function findUtilityModel(pi: ExtensionAPI): UtilityModelProviderLite | undefined {
	let found: UtilityModelProviderLite | undefined;
	try {
		pi.events?.emit(UTILITY_MODEL_CHANNEL, (provider: UtilityModelProviderLite) => {
			found = provider;
		});
	} catch {
		return undefined;
	}
	return found;
}

function isContextAlive(ctx: ExtensionContext | undefined): boolean {
	if (!ctx) return false;
	try {
		void ctx.mode;
		return true;
	} catch {
		return false;
	}
}

export default function recapExtension(pi: ExtensionAPI): void {
	const instanceId = Symbol("recap-instance");
	const ownerRegistry = getOwnerRegistry();
	const descriptionCache = new RecapDescriptionCache();

	let activeCtx: ExtensionContext | undefined;
	let disposed = false;
	let secondary = false;
	let isRecapping = false;
	let settingSessionNameInternally = false;
	let requestSeq = 0;
	let inFlightController: AbortController | undefined;
	let pendingAutoImmediate: ReturnType<typeof setImmediate> | undefined;
	let pendingInstallImmediate: ReturnType<typeof setImmediate> | undefined;
	let lastAutoAttemptedUserKey: string | undefined;

	const hasOtherLiveOwner = (): boolean => {
		const owner = ownerRegistry.current;
		if (!owner || owner.id === instanceId) return false;
		if (owner.isAlive()) return true;
		ownerRegistry.current = undefined;
		return false;
	};

	const isSecondary = (): boolean => secondary || hasOtherLiveOwner();

	const claimOwnershipIfPrimary = (): boolean => {
		if (hasOtherLiveOwner()) return false;
		ownerRegistry.current = {
			id: instanceId,
			isAlive: () => !disposed && isContextAlive(activeCtx),
		};
		return true;
	};

	function cancelInFlightRecap(syncUi = true): void {
		requestSeq++;
		if (inFlightController) {
			inFlightController.abort();
			inFlightController = undefined;
		}
		if (isRecapping) {
			isRecapping = false;
			if (syncUi) editorController.syncState();
		}
	}

	const editorController = createRecapEditorController({
		getSessionName: () => {
			try {
				return pi.getSessionName();
			} catch {
				try {
					return activeCtx?.sessionManager.getSessionName();
				} catch {
					return undefined;
				}
			}
		},
		isRecapping: () => isRecapping,
		onOpenResume: () => {
			if (disposed || isSecondary() || !activeCtx || activeCtx.mode !== "tui" || !activeCtx.hasUI) {
				return false;
			}
			try {
				pi.sendUserMessage(`/${RECAP_COMMAND} ${INTERNAL_RESUME_ARG}`, { expandPromptTemplates: true });
				return true;
			} catch {
				return false;
			}
		},
	});

	async function runRecap(ctx: ExtensionContext): Promise<boolean> {
		if (disposed || isSecondary() || !isContextAlive(ctx)) return false;

		const provider = findUtilityModel(pi);
		if (!provider) return false;
		const resolved = provider.resolve(ctx, { fallbackToMain: false });
		if (!resolved) return false;

		const turns = extractPureConversation(ctx.sessionManager.getBranch());
		if (turns.length === 0) return false;

		let currentSystemPrompt = "";
		try {
			currentSystemPrompt = ctx.getSystemPrompt();
		} catch {
			currentSystemPrompt = "";
		}

		const desiredMaxTokens = resolved.thinkingLevel === "off" ? 256 : 2048;
		const modelMaxTokens =
			typeof resolved.model.maxTokens === "number" && resolved.model.maxTokens > 0
				? resolved.model.maxTokens
				: desiredMaxTokens;
		const maxTokens = Math.min(desiredMaxTokens, modelMaxTokens);

		const { systemPrompt, prompt } = buildRecapRequest({
			turns,
			currentSystemPrompt,
			contextWindow: resolved.model.contextWindow,
			maxOutputTokens: maxTokens,
		});

		inFlightController?.abort();
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), RECAP_TIMEOUT_MS);
		timeout.unref?.();

		const seq = ++requestSeq;
		inFlightController = controller;
		isRecapping = true;
		editorController.syncState();

		try {
			const result = await provider.completeText(ctx, {
				systemPrompt,
				prompt,
				maxTokens,
				signal: controller.signal,
				fallbackToMain: false,
			});
			if (disposed || seq !== requestSeq || !isContextAlive(ctx) || !result) {
				return false;
			}

			const parsed = parseRecapResponse(result.text);
			if (!parsed) return false;

			const record: RecapRecord = {
				name: parsed.name,
				description: parsed.description,
				updatedAt: new Date().toISOString(),
			};
			settingSessionNameInternally = true;
			try {
				pi.setSessionName(record.name);
			} finally {
				settingSessionNameInternally = false;
			}
			pi.appendEntry(RECAP_CUSTOM_TYPE, record);
			descriptionCache.invalidate(ctx.sessionManager.getSessionFile());
			return true;
		} catch {
			// Utility model errors or aborts never disrupt the main conversation.
			return false;
		} finally {
			clearTimeout(timeout);
			if (seq === requestSeq) {
				inFlightController = undefined;
				isRecapping = false;
				editorController.syncState();
			}
		}
	}

	function maybeAutoTriggerRecap(ctx: ExtensionContext): void {
		if (disposed || isSecondary() || isRecapping || !isContextAlive(ctx)) return;
		const branch = ctx.sessionManager.getBranch();
		if (hasRecapEntry(branch)) return;

		const latestUserTurn = findLatestUserTurn(branch);
		if (!latestUserTurn) return;

		const turnKey = latestUserTurn.id ?? `text:${latestUserTurn.text}`;
		if (turnKey === lastAutoAttemptedUserKey) return;

		const provider = findUtilityModel(pi);
		const resolved = provider?.resolve(ctx, { fallbackToMain: false });
		if (!provider || !resolved) {
			// Leave lastAutoAttemptedUserKey unset so configuring utility-model later triggers on the next turn.
			return;
		}

		lastAutoAttemptedUserKey = turnKey;
		void runRecap(ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		if (pendingInstallImmediate !== undefined) {
			clearImmediate(pendingInstallImmediate);
			pendingInstallImmediate = undefined;
		}
		lastAutoAttemptedUserKey = undefined;
		secondary = !claimOwnershipIfPrimary();
		if (secondary) return;
		activeCtx = ctx;
		if (ctx.hasUI) {
			editorController.ensureInstalled(ctx);
			queueMicrotask(() => {
				if (!disposed && !isSecondary() && isContextAlive(ctx) && ctx.hasUI) {
					editorController.ensureInstalled(ctx);
				}
			});
			pendingInstallImmediate = setImmediate(() => {
				pendingInstallImmediate = undefined;
				if (!disposed && !isSecondary() && isContextAlive(ctx) && ctx.hasUI) {
					editorController.ensureInstalled(ctx);
				}
			});
			pendingInstallImmediate.unref?.();
		}
	});

	pi.on("resources_discover", (_event, ctx) => {
		if (disposed || isSecondary()) return;
		activeCtx = ctx;
		// Re-wrap in case another extension (e.g. prompt-stash) called setEditorComponent after us.
		if (ctx.hasUI) {
			editorController.ensureInstalled(ctx);
		}
	});

	pi.on("message_end", (event, ctx) => {
		if (disposed || isSecondary()) return;
		activeCtx = ctx;
		if (event.message.role !== "user") return;
		// AgentSession appends event.message to SessionManager after emitMessageEnd's microtasks drain.
		if (pendingAutoImmediate !== undefined) {
			clearImmediate(pendingAutoImmediate);
		}
		pendingAutoImmediate = setImmediate(() => {
			pendingAutoImmediate = undefined;
			maybeAutoTriggerRecap(ctx);
		});
	});

	pi.on("turn_start", (_event, ctx) => {
		if (disposed || isSecondary()) return;
		activeCtx = ctx;
		maybeAutoTriggerRecap(ctx);
	});

	pi.on("session_info_changed", (_event, ctx) => {
		if (disposed || isSecondary()) return;
		activeCtx = ctx;
		if (!settingSessionNameInternally && isRecapping) {
			cancelInFlightRecap();
			return;
		}
		editorController.requestRender();
	});

	pi.on("session_before_tree", (_event, ctx) => {
		if (disposed || isSecondary()) return;
		activeCtx = ctx;
		cancelInFlightRecap();
	});

	pi.on("session_tree", (_event, ctx) => {
		if (disposed || isSecondary()) return;
		activeCtx = ctx;
		cancelInFlightRecap();
		editorController.requestRender();
	});

	pi.on("agent_settled", (event, ctx) => {
		if (disposed || isSecondary()) return;
		activeCtx = ctx;
		if (event.aborted && isRecapping) {
			cancelInFlightRecap();
			if (isContextAlive(ctx) && !hasRecapEntry(ctx.sessionManager.getBranch())) {
				lastAutoAttemptedUserKey = undefined;
			}
		}
	});

	pi.on("session_shutdown", () => {
		disposed = true;
		if (pendingAutoImmediate !== undefined) {
			clearImmediate(pendingAutoImmediate);
			pendingAutoImmediate = undefined;
		}
		if (pendingInstallImmediate !== undefined) {
			clearImmediate(pendingInstallImmediate);
			pendingInstallImmediate = undefined;
		}
		cancelInFlightRecap(false);
		editorController.dispose();
		activeCtx = undefined;
		if (ownerRegistry.current?.id === instanceId) {
			ownerRegistry.current = undefined;
		}
	});

	pi.registerCommand(RECAP_COMMAND, {
		description: "Summarize session conversation into a name and description via utility-model",
		handler: async (args, ctx) => {
			if (disposed || isSecondary()) return;
			activeCtx = ctx;

			if (args.trim() === INTERNAL_RESUME_ARG) {
				await openRecapResumeSelector(pi, ctx, descriptionCache);
				return;
			}

			const provider = findUtilityModel(pi);
			const resolved = provider?.resolve(ctx, { fallbackToMain: false });
			if (!provider || !resolved) {
				return;
			}

			const turns = extractPureConversation(ctx.sessionManager.getBranch());
			if (turns.length === 0) {
				return;
			}

			if (ctx.mode === "tui") {
				void runRecap(ctx);
			} else {
				await runRecap(ctx);
			}
		},
	});
}
