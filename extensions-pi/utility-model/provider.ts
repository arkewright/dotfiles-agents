/**
 * Cross-extension contract for discovering and invoking the configured utility model.
 *
 * Consumers never import this extension directly at runtime: they emit a reply callback on
 * `UTILITY_MODEL_CHANNEL` via `pi.events` and fall back to the main model when absent or unset.
 */

import type { Api, AssistantMessage, Context, Model, ModelsSimpleStreamOptions, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	clampUtilityThinkingLevel,
	isConfigured,
	splitModelRef,
	type ThinkingCapableModel,
	type UtilityModelConfig,
	type UtilityThinkingLevel,
} from "./config.ts";

/** Synchronous discovery channel on `pi.events`. */
export const UTILITY_MODEL_CHANNEL = "pi.utility-model:get";

export interface ResolvedUtilityModel {
	model: Model<Api>;
	/** Clamped to a thinking level supported by `model`. */
	thinkingLevel: UtilityThinkingLevel;
	/** `"utility"` when using the configured utility model; `"main"` when falling back to `ctx.model`. */
	source: "utility" | "main";
}

export interface ResolveUtilityModelOptions {
	/** Fall back to `ctx.model` when unset or unavailable. Defaults to `true`. */
	fallbackToMain?: boolean;
	/** Requested thinking level when falling back to `ctx.model`. Defaults to `"off"`. */
	fallbackThinking?: UtilityThinkingLevel;
}

export interface CompleteUtilityTextOptions extends ResolveUtilityModelOptions {
	systemPrompt?: string;
	prompt: string;
	maxTokens?: number;
	signal?: AbortSignal;
}

export interface CompleteUtilityTextResult {
	text: string;
	resolved: ResolvedUtilityModel;
}

export interface UtilityModelProvider {
	/** Current effective config. Unset (or cleared due to invalid config) returns `{}`. */
	getConfig(): UtilityModelConfig;
	/**
	 * Resolve the concrete model and thinking level for a helper call.
	 *
	 * - Configured and available -> `{ model, thinkingLevel, source: "utility" }`.
	 * - Unset (empty) or unavailable -> falls back to `ctx.model` (`source: "main"`) unless
	 *   `fallbackToMain` is `false`, or returns `undefined` if `ctx.model` is also absent.
	 */
	resolve(ctx: ExtensionContext, options?: ResolveUtilityModelOptions): ResolvedUtilityModel | undefined;
	/**
	 * Run a single tool-free, context-isolated text completion with the resolved utility model.
	 * Returns `undefined` when no model can be resolved.
	 */
	completeText(ctx: ExtensionContext, options: CompleteUtilityTextOptions): Promise<CompleteUtilityTextResult | undefined>;
}

export type UtilityModelProviderReply = (provider: UtilityModelProvider) => void;

export interface CreateUtilityModelProviderOptions {
	getConfig: (ctx?: ExtensionContext) => UtilityModelConfig;
	clampThinking?: (model: Model<Api>, level: UtilityThinkingLevel) => UtilityThinkingLevel;
	onWarning?: (message: string, ctx: ExtensionContext) => void;
}

function extractText(message: AssistantMessage): string {
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function toReasoningOption(level: UtilityThinkingLevel): ThinkingLevel | undefined {
	return level === "off" ? undefined : level;
}

export function createUtilityModelProvider(options: CreateUtilityModelProviderOptions): UtilityModelProvider {
	const clamp = options.clampThinking
		?? ((model: Model<Api>, level: UtilityThinkingLevel) =>
			clampUtilityThinkingLevel(model as unknown as ThinkingCapableModel, level));

	const readConfig = (ctx?: ExtensionContext): UtilityModelConfig => {
		const config = options.getConfig(ctx);
		return isConfigured(config) ? { model: config.model, thinkingLevel: config.thinkingLevel } : {};
	};

	const getConfig = (): UtilityModelConfig => readConfig();

	const resolve = (ctx: ExtensionContext, resolveOptions?: ResolveUtilityModelOptions): ResolvedUtilityModel | undefined => {
		const config = readConfig(ctx);
		if (isConfigured(config)) {
			const { provider, modelId } = splitModelRef(config.model);
			const available = ctx.modelRegistry.getAvailable();
			const matched = available.find((model) => model.provider === provider && model.id === modelId);
			if (matched) {
				return {
					model: matched,
					thinkingLevel: clamp(matched, config.thinkingLevel),
					source: "utility",
				};
			}
			options.onWarning?.(
				`utility-model: configured model ${JSON.stringify(config.model)} is not available; falling back to main model`,
				ctx,
			);
		}

		if (resolveOptions?.fallbackToMain === false) return undefined;
		if (!ctx.model) return undefined;
		const fallbackThinking = resolveOptions?.fallbackThinking ?? "off";
		return {
			model: ctx.model,
			thinkingLevel: clamp(ctx.model, fallbackThinking),
			source: "main",
		};
	};

	const completeText = async (
		ctx: ExtensionContext,
		callOptions: CompleteUtilityTextOptions,
	): Promise<CompleteUtilityTextResult | undefined> => {
		const resolved = resolve(ctx, {
			fallbackToMain: callOptions.fallbackToMain,
			fallbackThinking: callOptions.fallbackThinking,
		});
		if (!resolved) return undefined;

		const context: Context = {
			...(callOptions.systemPrompt ? { systemPrompt: callOptions.systemPrompt } : {}),
			messages: [{ role: "user", content: callOptions.prompt, timestamp: Date.now() }],
		};
		const reasoning = toReasoningOption(resolved.thinkingLevel);
		const streamOptions: ModelsSimpleStreamOptions = {
			...(reasoning !== undefined ? { reasoning } : {}),
			...(callOptions.maxTokens !== undefined ? { maxTokens: callOptions.maxTokens } : {}),
			...(callOptions.signal ? { signal: callOptions.signal } : {}),
		};
		const message = await ctx.modelRegistry.streamSimple(resolved.model, context, streamOptions).result();
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			throw new Error(message.errorMessage || `Utility model request ${message.stopReason}`);
		}
		return {
			text: extractText(message),
			resolved,
		};
	};

	return { getConfig, resolve, completeText };
}
