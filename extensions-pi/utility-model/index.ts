/**
 * utility-model extension: configures a lightweight helper model and thinking level in
 * `~/.pi/agent/utility-model.json` for other extensions (such as `jobs`) to discover via
 * `pi.events` without tight coupling.
 *
 * Only two effective states exist:
 * - Unset (`{}`): callers fall back to the active main model.
 * - Paired (`{ model: "provider/modelId", thinkingLevel }`): callers use the configured model.
 *
 * A hand-edited file that sets `model` without `thinkingLevel` (or is otherwise malformed) emits a
 * warning and clears the effective config to `{}` so callers safely fall back to the main model.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import { type Api, clampThinkingLevel, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
	isConfigured,
	isUtilityThinkingLevel,
	isValidModelRef,
	type LoadConfigResult,
	readUtilityModelConfig,
	resolveEffectiveConfig,
	splitModelRef,
	UTILITY_MODEL_CONFIG_FILE,
	UTILITY_MODEL_FLAG,
	UTILITY_THINKING_FLAG,
	UTILITY_THINKING_LEVELS,
	type UtilityModelConfig,
	type UtilityModelFlagValues,
	type UtilityThinkingLevel,
	writeUtilityModelConfig,
} from "./config.ts";
import {
	createUtilityModelProvider,
	UTILITY_MODEL_CHANNEL,
	type UtilityModelProviderReply,
} from "./provider.ts";
import { pickThinkingLevel, pickUtilityModel } from "./selector.ts";

export {
	UTILITY_MODEL_CHANNEL,
	type CompleteUtilityTextOptions,
	type CompleteUtilityTextResult,
	type ResolvedUtilityModel,
	type ResolveUtilityModelOptions,
	type UtilityModelProvider,
	type UtilityModelProviderReply,
} from "./provider.ts";
export {
	UTILITY_MODEL_CONFIG_FILE,
	UTILITY_MODEL_FLAG,
	UTILITY_THINKING_FLAG,
	UTILITY_THINKING_LEVELS,
	type UtilityModelConfig,
	type UtilityThinkingLevel,
} from "./config.ts";

interface FileStamp {
	exists: boolean;
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
	ino: bigint;
}

interface UtilityModelOwner {
	id: symbol;
	isAlive: () => boolean;
}

interface GlobalUtilityModelState {
	clearedConfigPaths: Set<string>;
	owner?: UtilityModelOwner;
}

function getGlobalUtilityModelState(): GlobalUtilityModelState {
	const holder = globalThis as { __piUtilityModelState?: GlobalUtilityModelState };
	if (!holder.__piUtilityModelState) {
		holder.__piUtilityModelState = {
			clearedConfigPaths: new Set(),
			owner: undefined,
		};
	}
	return holder.__piUtilityModelState;
}

function isContextAlive(ctx: ExtensionContext | undefined): boolean {
	if (!ctx) return false;
	try {
		void ctx.hasUI;
		return true;
	} catch {
		return false;
	}
}

function fileStamp(path: string): FileStamp {
	try {
		const stat = statSync(path, { bigint: true });
		return { exists: true, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, ino: stat.ino };
	} catch {
		return { exists: false, mtimeNs: -1n, ctimeNs: -1n, size: -1n, ino: -1n };
	}
}

function sameStamp(a: FileStamp | undefined, b: FileStamp): boolean {
	return (
		a !== undefined &&
		a.exists === b.exists &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs &&
		a.size === b.size &&
		a.ino === b.ino
	);
}

function notify(
	ctx: ExtensionContext | undefined,
	message: string,
	level: "info" | "warning" | "error",
	suppressConsole = false,
): void {
	if (ctx) {
		try {
			if (ctx.hasUI) {
				ctx.ui.notify(message, level);
				return;
			}
		} catch {
			// Stale context after reload, session replacement, or disposal — never scribble onto TUI stdout/stderr.
			return;
		}
	}
	if (suppressConsole) return;
	let mode: string | undefined;
	try {
		mode = ctx?.mode;
	} catch {
		return;
	}
	if (level === "info" && mode !== "json" && mode !== "rpc") {
		console.log(message);
	} else {
		console.error(message);
	}
}

function findModelInList(models: readonly Model<Api>[], ref: string): Model<Api> | undefined {
	if (!isValidModelRef(ref)) return undefined;
	const { provider, modelId } = splitModelRef(ref);
	return models.find((model) => model.provider === provider && model.id === modelId);
}

function findAvailableModel(ctx: ExtensionContext, ref: string): Model<Api> | undefined {
	return findModelInList(ctx.modelRegistry.getAvailable(), ref);
}

export default function utilityModelExtension(pi: ExtensionAPI): void {
	pi.registerFlag(UTILITY_MODEL_FLAG, {
		description: "Utility model (provider/modelId) for helper tasks; requires --utility-thinking or paired config",
		type: "string",
	});
	pi.registerFlag(UTILITY_THINKING_FLAG, {
		description: `Thinking level for utility model (${UTILITY_THINKING_LEVELS.join("|")})`,
		type: "string",
	});

	const globalState = getGlobalUtilityModelState();
	const instanceId = Symbol("utility-model-instance");
	const configPath = join(getAgentDir(), UTILITY_MODEL_CONFIG_FILE);
	let activeCtx: ExtensionContext | undefined;
	let disposed = false;
	let secondary = false;
	let cachedStamp: FileStamp | undefined;
	let cachedResult: LoadConfigResult | undefined;
	let lastWarning: string | undefined;
	let lastUnavailableWarning: string | undefined;

	const hasOtherLiveOwner = (): boolean => {
		const current = globalState.owner;
		if (!current || current.id === instanceId) return false;
		if (current.isAlive()) return true;
		globalState.owner = undefined;
		return false;
	};

	function currentFlags(): UtilityModelFlagValues | undefined {
		if (globalState.clearedConfigPaths.has(configPath)) return undefined;
		let model: string | boolean | undefined;
		let thinkingLevel: string | boolean | undefined;
		try {
			model = pi.getFlag(UTILITY_MODEL_FLAG);
			thinkingLevel = pi.getFlag(UTILITY_THINKING_FLAG);
		} catch {
			// Stale ExtensionAPI after /reload or session replacement.
			return undefined;
		}
		if (model === undefined && thinkingLevel === undefined) return undefined;
		return { model, thinkingLevel };
	}

	function reportWarning(warning: string | undefined, ctx?: ExtensionContext): void {
		if (!warning) {
			lastWarning = undefined;
			return;
		}
		if (warning === lastWarning) return;
		lastWarning = warning;
		notify(ctx ?? activeCtx, warning, "warning", secondary || hasOtherLiveOwner());
	}

	function loadEffective(ctx?: ExtensionContext): UtilityModelConfig {
		const flags = currentFlags();
		const stamp = fileStamp(configPath);
		let result: LoadConfigResult;
		if (flags) {
			result = resolveEffectiveConfig(configPath, flags);
			cachedStamp = undefined;
			cachedResult = undefined;
		} else if (cachedResult && sameStamp(cachedStamp, stamp)) {
			result = cachedResult;
		} else {
			result = readUtilityModelConfig(configPath);
			cachedStamp = stamp;
			cachedResult = result;
		}
		reportWarning(result.warning, ctx);
		return result.config;
	}

	function saveConfig(config: UtilityModelConfig): void {
		writeUtilityModelConfig(configPath, config);
		globalState.clearedConfigPaths.add(configPath);
		cachedStamp = fileStamp(configPath);
		cachedResult = { config };
		lastWarning = undefined;
		lastUnavailableWarning = undefined;
	}

	const provider = createUtilityModelProvider({
		getConfig: (ctx) => loadEffective(ctx),
		clampThinking: (model, level) => clampThinkingLevel(model, level) as UtilityThinkingLevel,
		onWarning: (message, ctx) => {
			if (message === lastUnavailableWarning) return;
			lastUnavailableWarning = message;
			notify(ctx, message, "warning", secondary || hasOtherLiveOwner());
		},
	});

	pi.events.on(UTILITY_MODEL_CHANNEL, (reply) => {
		if (typeof reply === "function") (reply as UtilityModelProviderReply)(provider);
	});

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		secondary = hasOtherLiveOwner();
		if (!secondary) {
			activeCtx = ctx;
			globalState.owner = {
				id: instanceId,
				isAlive: () => !disposed && isContextAlive(activeCtx),
			};
		}
		lastWarning = undefined;
		lastUnavailableWarning = undefined;
		loadEffective(ctx);
	});

	pi.on("session_shutdown", () => {
		disposed = true;
		activeCtx = undefined;
		if (globalState.owner?.id === instanceId) {
			globalState.owner = undefined;
		}
	});

	function formatStatus(ctx: ExtensionContext): string {
		const config = loadEffective(ctx);
		const resolved = provider.resolve(ctx);
		const lines: string[] = [];
		if (isConfigured(config)) {
			lines.push(`Utility model: ${config.model} (thinking: ${config.thinkingLevel})`);
		} else {
			lines.push("Utility model: (unset — fallback to main model)");
		}
		if (resolved) {
			const origin = resolved.source === "utility" ? "utility" : "main fallback";
			lines.push(`Effective: ${resolved.model.provider}/${resolved.model.id} (thinking: ${resolved.thinkingLevel}, ${origin})`);
		} else {
			lines.push("Effective: none (no active main model)");
		}
		lines.push(`Config: ${configPath}`);
		return lines.join("\n");
	}

	async function handleSetModel(
		ctx: ExtensionCommandContext,
		modelRefArg: string,
		thinkingArg: string | undefined,
	): Promise<void> {
		if (!isValidModelRef(modelRefArg)) {
			notify(ctx, `Invalid model ${JSON.stringify(modelRefArg)}; expected provider/modelId.`, "error");
			return;
		}
		const target = findAvailableModel(ctx, modelRefArg);
		if (!target) {
			notify(ctx, `Model ${JSON.stringify(modelRefArg)} is not available (check provider auth or /model).`, "error");
			return;
		}
		const supported = getSupportedThinkingLevels(target) as UtilityThinkingLevel[];
		let thinkingLevel: UtilityThinkingLevel | undefined;
		if (thinkingArg === undefined) {
			if (!ctx.hasUI || ctx.mode === "rpc") {
				notify(
					ctx,
					`Thinking level is required when setting a utility model. Supported for ${modelRefArg}: ${supported.join(", ")}.`,
					"error",
				);
				return;
			}
			const current = loadEffective(ctx);
			const currentLevel = isConfigured(current) && current.model === modelRefArg ? current.thinkingLevel : undefined;
			thinkingLevel = await pickThinkingLevel(ctx, target, currentLevel);
			if (!thinkingLevel || disposed || !isContextAlive(ctx)) return;
		} else {
			if (!isUtilityThinkingLevel(thinkingArg)) {
				notify(
					ctx,
					`Invalid thinking level ${JSON.stringify(thinkingArg)}; expected one of ${UTILITY_THINKING_LEVELS.join(", ")}.`,
					"error",
				);
				return;
			}
			if (!supported.includes(thinkingArg)) {
				notify(
					ctx,
					`Thinking level ${JSON.stringify(thinkingArg)} is not supported by ${modelRefArg} (supported: ${supported.join(", ")}).`,
					"error",
				);
				return;
			}
			thinkingLevel = thinkingArg;
		}

		saveConfig({ model: modelRefArg, thinkingLevel });
		notify(ctx, `Utility model set to ${modelRefArg} (thinking: ${thinkingLevel}).`, "info");
	}

	async function handleSetThinking(ctx: ExtensionCommandContext, levelArg: string | undefined): Promise<void> {
		const current = loadEffective(ctx);
		if (!isConfigured(current)) {
			notify(ctx, "No utility model configured; set a model first (e.g. /utility-model provider/model low).", "error");
			return;
		}
		const target = findAvailableModel(ctx, current.model);
		const supported = target
			? (getSupportedThinkingLevels(target) as UtilityThinkingLevel[])
			: [...UTILITY_THINKING_LEVELS];
		if (levelArg === undefined) {
			if (!ctx.hasUI || ctx.mode === "rpc" || !target) {
				notify(ctx, `Specify a thinking level: ${supported.join(", ")}.`, "error");
				return;
			}
			const picked = await pickThinkingLevel(ctx, target, current.thinkingLevel);
			if (!picked || disposed || !isContextAlive(ctx)) return;
			saveConfig({ model: current.model, thinkingLevel: picked });
			notify(ctx, `Utility model thinking level set to ${picked} (${current.model}).`, "info");
			return;
		}
		if (!isUtilityThinkingLevel(levelArg)) {
			notify(ctx, `Invalid thinking level ${JSON.stringify(levelArg)}; expected one of ${UTILITY_THINKING_LEVELS.join(", ")}.`, "error");
			return;
		}
		if (!supported.includes(levelArg)) {
			notify(ctx, `Thinking level ${JSON.stringify(levelArg)} is not supported by ${current.model} (supported: ${supported.join(", ")}).`, "error");
			return;
		}
		saveConfig({ model: current.model, thinkingLevel: levelArg });
		notify(ctx, `Utility model thinking level set to ${levelArg} (${current.model}).`, "info");
	}

	pi.registerCommand("utility-model", {
		description: "Configure utility model and thinking level for helper extensions (unset falls back to main model)",
		getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
			const trimmedStart = prefix.trimStart();
			const endsWithSpace = /\s$/.test(prefix);
			const tokens = trimmedStart ? trimmedStart.split(/\s+/) : [];
			let models: readonly Model<Api>[] = [];
			if (activeCtx) {
				try {
					models = activeCtx.modelRegistry.getAvailable();
				} catch {
					activeCtx = undefined;
				}
			}

			if (tokens.length === 0 || (tokens.length === 1 && !endsWithSpace)) {
				const q = (tokens[0] ?? "").toLowerCase();
				const items: AutocompleteItem[] = [
					{ value: "status", label: "status", description: "Show current utility model configuration" },
					{ value: "clear", label: "clear", description: "Clear utility model (fall back to main model)" },
					{ value: "thinking", label: "thinking", description: "Change thinking level of current utility model" },
					...models.map((m) => {
						const ref = `${m.provider}/${m.id}`;
						return { value: ref, label: ref, description: m.name !== m.id ? m.name : undefined };
					}),
				];
				const matched = items.filter((item) => item.value.toLowerCase().includes(q));
				return matched.length > 0 ? matched : null;
			}

			if (tokens.length === 1 && endsWithSpace || (tokens.length === 2 && !endsWithSpace)) {
				const first = tokens[0]!;
				const second = endsWithSpace ? "" : (tokens[1] ?? "").toLowerCase();
				if (first === "thinking") {
					const current = loadEffective();
					const target = isConfigured(current) ? findModelInList(models, current.model) : undefined;
					const levels = target ? (getSupportedThinkingLevels(target) as UtilityThinkingLevel[]) : [...UTILITY_THINKING_LEVELS];
					return levels
						.filter((level) => level.startsWith(second))
						.map((level) => ({ value: `thinking ${level}`, label: level }));
				}
				if (isValidModelRef(first)) {
					const target = findModelInList(models, first);
					const levels = target ? (getSupportedThinkingLevels(target) as UtilityThinkingLevel[]) : [...UTILITY_THINKING_LEVELS];
					return levels
						.filter((level) => level.startsWith(second))
						.map((level) => ({ value: `${first} ${level}`, label: level }));
				}
			}

			return null;
		},
		handler: async (args, ctx) => {
			if (!secondary) activeCtx = ctx;
			const trimmed = args.trim();
			if (!trimmed) {
				if (!ctx.hasUI || ctx.mode === "rpc") {
					notify(ctx, formatStatus(ctx), "info");
					return;
				}
				const current = loadEffective(ctx);
				const selection = await pickUtilityModel(ctx, current);
				if (!selection || disposed || !isContextAlive(ctx)) return;
				if (selection.kind === "clear") {
					saveConfig({});
					notify(ctx, "Utility model cleared (falling back to main model).", "info");
				} else {
					saveConfig({ model: selection.model, thinkingLevel: selection.thinkingLevel });
					notify(ctx, `Utility model set to ${selection.model} (thinking: ${selection.thinkingLevel}).`, "info");
				}
				return;
			}

			const parts = trimmed.split(/\s+/);
			const first = parts[0]!;
			if (first === "status") {
				notify(ctx, formatStatus(ctx), "info");
				return;
			}
			if (first === "clear" || first === "unset" || first === "reset") {
				saveConfig({});
				notify(ctx, "Utility model cleared (falling back to main model).", "info");
				return;
			}
			if (first === "thinking") {
				if (parts.length > 2) {
					notify(ctx, "Usage: /utility-model thinking <level>", "error");
					return;
				}
				await handleSetThinking(ctx, parts[1]);
				return;
			}
			if (parts.length > 2) {
				notify(ctx, "Usage: /utility-model [status|clear|thinking <level>|<provider/modelId> [thinkingLevel]]", "error");
				return;
			}
			await handleSetModel(ctx, first, parts[1]);
		},
	});
}
