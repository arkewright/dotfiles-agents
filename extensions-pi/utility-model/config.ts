/**
 * Configuration storage and strict paired validation for the utility-model extension.
 *
 * Only two states are valid:
 * - Unset: `{}` (both `model` and `thinkingLevel` are `undefined`) -> callers fall back to the main model.
 * - Paired: `{ model: "provider/modelId", thinkingLevel }` -> callers use the configured utility model.
 *
 * A partial or malformed file (for example, `model` set without `thinkingLevel`) produces a warning
 * and resolves to the unset state so callers safely fall back to the main model.
 *
 * Dependency-free on purpose so unit tests can run directly with `node --test`.
 */

import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const UTILITY_MODEL_CONFIG_FILE = "utility-model.json";
export const UTILITY_MODEL_FLAG = "utility-model";
export const UTILITY_THINKING_FLAG = "utility-thinking";

export const UTILITY_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type UtilityThinkingLevel = (typeof UTILITY_THINKING_LEVELS)[number];

export type UtilityModelConfig =
	| { model?: undefined; thinkingLevel?: undefined }
	| { model: string; thinkingLevel: UtilityThinkingLevel };

export interface LoadConfigResult {
	config: UtilityModelConfig;
	warning?: string;
}

export interface UtilityModelFlagValues {
	model?: unknown;
	thinkingLevel?: unknown;
}

const CONFIG_LIMIT = 64 * 1024;
const ALLOWED_KEYS = new Set(["model", "thinkingLevel"]);

export function isUtilityThinkingLevel(value: unknown): value is UtilityThinkingLevel {
	return typeof value === "string" && (UTILITY_THINKING_LEVELS as readonly string[]).includes(value);
}

/** Validate `provider/modelId` (modelId itself may contain `/`, e.g. OpenRouter IDs). */
export function isValidModelRef(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.trim() !== value || /\s/.test(value)) {
		return false;
	}
	const slash = value.indexOf("/");
	return slash > 0 && slash < value.length - 1;
}

export function splitModelRef(ref: string): { provider: string; modelId: string } {
	const slash = ref.indexOf("/");
	if (slash <= 0 || slash === ref.length - 1) {
		throw new Error(`Invalid model reference ${JSON.stringify(ref)}; expected provider/modelId`);
	}
	return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

export function isConfigured(config: UtilityModelConfig): config is { model: string; thinkingLevel: UtilityThinkingLevel } {
	return config.model !== undefined && config.thinkingLevel !== undefined;
}

function isEmptyValue(value: unknown): boolean {
	return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

function normalizeFlag(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Validate parsed JSON data under the strict paired-or-empty rule. */
export function parseConfigData(data: unknown, sourceLabel: string): LoadConfigResult {
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		return {
			config: {},
			warning: `${sourceLabel} must be a JSON object; utility model cleared (falling back to main model)`,
		};
	}
	const record = data as Record<string, unknown>;
	const unknownKeys = Object.keys(record).filter((key) => !ALLOWED_KEYS.has(key));
	if (unknownKeys.length > 0) {
		return {
			config: {},
			warning: `${sourceLabel} has unknown key(s) (${unknownKeys.join(", ")}); utility model cleared (falling back to main model)`,
		};
	}

	const rawModel = record.model;
	const rawThinking = record.thinkingLevel;
	const modelEmpty = isEmptyValue(rawModel);
	const thinkingEmpty = isEmptyValue(rawThinking);

	if (modelEmpty && thinkingEmpty) {
		return { config: {} };
	}
	if (!modelEmpty && thinkingEmpty) {
		return {
			config: {},
			warning: `${sourceLabel} sets "model" without "thinkingLevel"; utility model cleared (falling back to main model)`,
		};
	}
	if (modelEmpty && !thinkingEmpty) {
		return {
			config: {},
			warning: `${sourceLabel} sets "thinkingLevel" without "model"; utility model cleared (falling back to main model)`,
		};
	}
	if (!isValidModelRef(rawModel)) {
		return {
			config: {},
			warning: `${sourceLabel} has invalid "model" (${JSON.stringify(rawModel)}, expected "provider/modelId"); utility model cleared (falling back to main model)`,
		};
	}
	if (!isUtilityThinkingLevel(rawThinking)) {
		return {
			config: {},
			warning: `${sourceLabel} has invalid "thinkingLevel" (${JSON.stringify(rawThinking)}, expected one of ${UTILITY_THINKING_LEVELS.join(", ")}); utility model cleared (falling back to main model)`,
		};
	}
	return { config: { model: rawModel, thinkingLevel: rawThinking } };
}

/** Read and validate `utility-model.json`. Missing file cleanly returns `{ config: {} }`. */
export function readUtilityModelConfig(path: string): LoadConfigResult {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: {} };
		return {
			config: {},
			warning: `Failed to read ${path}: ${error instanceof Error ? error.message : String(error)}; utility model cleared (falling back to main model)`,
		};
	}

	let source: string;
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) {
			return {
				config: {},
				warning: `${path} must be a regular file; utility model cleared (falling back to main model)`,
			};
		}
		if (stat.size > CONFIG_LIMIT) {
			return {
				config: {},
				warning: `${path} exceeds 64 KiB; utility model cleared (falling back to main model)`,
			};
		}
		const buffer = Buffer.alloc(CONFIG_LIMIT + 1);
		let size = 0;
		while (size < buffer.length) {
			const n = readSync(fd, buffer, size, buffer.length - size, null);
			if (!n) break;
			size += n;
		}
		if (size > CONFIG_LIMIT) {
			return {
				config: {},
				warning: `${path} exceeds 64 KiB; utility model cleared (falling back to main model)`,
			};
		}
		source = buffer.toString("utf8", 0, size);
	} catch (error) {
		return {
			config: {},
			warning: `Failed to read ${path}: ${error instanceof Error ? error.message : String(error)}; utility model cleared (falling back to main model)`,
		};
	} finally {
		closeSync(fd);
	}

	if (source.trim() === "") return { config: {} };
	let parsed: unknown;
	try {
		parsed = JSON.parse(source);
	} catch {
		return {
			config: {},
			warning: `${path} is not valid JSON; utility model cleared (falling back to main model)`,
		};
	}
	return parseConfigData(parsed, path);
}

/** Resolve effective config from CLI flags over `utility-model.json`, preserving paired-or-empty semantics. */
export function resolveEffectiveConfig(filePath: string, flags?: UtilityModelFlagValues): LoadConfigResult {
	const fileResult = readUtilityModelConfig(filePath);
	const flagModel = normalizeFlag(flags?.model);
	const flagThinking = normalizeFlag(flags?.thinkingLevel);

	if (flagModel === undefined && flagThinking === undefined) {
		return fileResult;
	}

	const model = flagModel ?? fileResult.config.model;
	const thinkingLevel = flagThinking ?? fileResult.config.thinkingLevel;
	const warnings: string[] = [];
	if (fileResult.warning) warnings.push(fileResult.warning);

	if (model === undefined) {
		warnings.push(`--${UTILITY_THINKING_FLAG} requires a configured model (pass --${UTILITY_MODEL_FLAG} or configure ${filePath}); utility model cleared (falling back to main model)`);
		return { config: {}, warning: warnings.join("; ") };
	}
	if (!isValidModelRef(model)) {
		warnings.push(`--${UTILITY_MODEL_FLAG} needs provider/modelId (got ${JSON.stringify(model)}); utility model cleared (falling back to main model)`);
		return { config: {}, warning: warnings.join("; ") };
	}
	if (thinkingLevel === undefined) {
		warnings.push(`--${UTILITY_MODEL_FLAG} requires --${UTILITY_THINKING_FLAG} (or thinkingLevel in ${filePath}); utility model cleared (falling back to main model)`);
		return { config: {}, warning: warnings.join("; ") };
	}
	if (!isUtilityThinkingLevel(thinkingLevel)) {
		warnings.push(`--${UTILITY_THINKING_FLAG} must be one of ${UTILITY_THINKING_LEVELS.join(", ")} (got ${JSON.stringify(thinkingLevel)}); utility model cleared (falling back to main model)`);
		return { config: {}, warning: warnings.join("; ") };
	}
	return {
		config: { model, thinkingLevel },
		...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
	};
}

/** Atomically write `utility-model.json`. Unset config writes `{}`. */
export function writeUtilityModelConfig(path: string, config: UtilityModelConfig): void {
	const payload = isConfigured(config) ? { model: config.model, thinkingLevel: config.thinkingLevel } : {};
	const content = `${JSON.stringify(payload, null, 2)}\n`;
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });
	const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	try {
		writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort cleanup of temp file.
		}
		throw error;
	}
}

/** Pure thinking-level support logic matching `@earendil-works/pi-ai` for dependency-free clamping. */
export interface ThinkingCapableModel {
	reasoning?: boolean;
	thinkingLevelMap?: Partial<Record<UtilityThinkingLevel, string | null | undefined>>;
}

export function supportedThinkingLevels(model: ThinkingCapableModel): UtilityThinkingLevel[] {
	if (!model.reasoning) return ["off"];
	return UTILITY_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export function clampUtilityThinkingLevel(model: ThinkingCapableModel, level: UtilityThinkingLevel): UtilityThinkingLevel {
	const available = supportedThinkingLevels(model);
	if (available.includes(level)) return level;
	const index = UTILITY_THINKING_LEVELS.indexOf(level);
	if (index < 0) return available[0] ?? "off";
	for (let i = index; i < UTILITY_THINKING_LEVELS.length; i++) {
		const candidate = UTILITY_THINKING_LEVELS[i]!;
		if (available.includes(candidate)) return candidate;
	}
	for (let i = index - 1; i >= 0; i--) {
		const candidate = UTILITY_THINKING_LEVELS[i]!;
		if (available.includes(candidate)) return candidate;
	}
	return available[0] ?? "off";
}
