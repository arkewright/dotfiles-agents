/**
 * /context - visualize how the model's context window is being used.
 *
 * - `/context` opens an inline dock panel in Pi's editor slot (framed with
 *   top/bottom borders like `/usage`) showing the 20x10 wafer grid, category
 *   breakdown, auto-compact window, and resource counts strip.
 * - `/context all` (or pressing `[a]` from `/context`, or targeted filters
 *   `tools` / `skills` / `files` / `messages`) renders a TUI-only custom entry
 *   directly inside Pi's scrollable message panel (never sent to the LLM).
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
	BuildSystemPromptOptions,
	ExtensionAPI,
	ExtensionCommandContext,
	Skill,
	SourceInfo,
	Theme,
	ThemeColor,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_COMPACTION_SETTINGS,
	DynamicBorder,
	estimateTokens,
	formatSkillsForPrompt,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Spacer,
	matchesKey,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	type AutocompleteItem,
	type Component,
} from "@earendil-works/pi-tui";

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

type EstimatableMessage = Parameters<typeof estimateTokens>[0];

/**
 * Count an arbitrary prompt fragment with Pi's own chars/4 estimator so every
 * figure in the report stays on the same scale as whole messages.
 */
function textTokens(text: string | undefined | null): number {
	if (!text) return 0;
	return estimateTokens({ role: "user", content: text } as EstimatableMessage);
}

function safeJson(value: unknown): string {
	if (value === undefined) return "";
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

function countMessage(message: unknown): number {
	return estimateTokens(message as EstimatableMessage);
}

// ---------------------------------------------------------------------------
// Report model
// ---------------------------------------------------------------------------

export interface Stat {
	label: string;
	tokens: number;
	color: ThemeColor;
	children?: Stat[];
	/** Children belong in a separate per-tool detail section when tools are expanded. */
	detail?: "calls" | "results";
}

export interface DetailItem {
	label: string;
	tokens: number;
	/** True when token count is a raw ~chars/4 estimate rather than reconciled/zero. */
	approx?: boolean;
}

export interface GroupedDetailItem extends DetailItem {
	group: string;
}

export interface CompactionBudget {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
	/** Effective reserved buffer tokens inside the window (0 when disabled or window <= 0). */
	bufferTokens: number;
	/** Auto-compact trigger threshold (window - bufferTokens), or window when disabled. */
	thresholdTokens: number;
}

export interface ContextFlags {
	showAll: boolean;
	showTools: boolean;
	showMcp: boolean;
	showFiles: boolean;
	showSkills: boolean;
	showMessages: boolean;
}

export interface ContextCounts {
	systemTools: number;
	mcpTools: number;
	memoryFiles: number;
	skills: number;
}

export interface ContextReport {
	commandLabel: string;
	modelId: string;
	modelLabel: string;
	window: number;
	used: number;
	usedKnown: boolean;
	free: number;
	compaction: CompactionBudget;
	stats: Stat[];
	messages: Stat;
	files: DetailItem[];
	skills: GroupedDetailItem[];
	systemTools: GroupedDetailItem[];
	mcpTools: DetailItem[];
	counts: ContextCounts;
	flags: ContextFlags;
}

const COLORS: Record<string, ThemeColor> = {
	system: "accent",
	tools: "syntaxFunction",
	mcpInstructions: "syntaxType",
	mcpTools: "syntaxVariable",
	memory: "success",
	skills: "mdLink",
	messages: "toolOutput",
	user: "userMessageText",
	assistant: "mdHeading",
	toolResults: "toolOutput",
	images: "mdLink",
	other: "customMessageLabel",
	summary: "syntaxString",
};

const MCP_RESOURCE_TOOLS = new Set([
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

const SUBCOMMANDS: AutocompleteItem[] = [
	{ value: "all", label: "all", description: "Expand MCP tools, system tools, memory files, skills, and messages" },
	{ value: "tools", label: "tools", description: "Expand system tools, MCP tools, and per-tool call/result breakdown" },
	{ value: "skills", label: "skills", description: "Expand skills grouped by source" },
	{ value: "files", label: "files", description: "Expand memory / project context files" },
	{ value: "messages", label: "messages", description: "Expand conversation message breakdown" },
];

export function parseContextFlags(args: string | undefined): ContextFlags {
	const text = (args ?? "").trim().toLowerCase();
	const showAll = /\b(all|verbose)\b|-v\b/.test(text);
	const toolsFlag = /\b(tools?|mcp)\b/.test(text);
	return {
		showAll,
		showTools: showAll || toolsFlag,
		showMcp: showAll || toolsFlag,
		showFiles: showAll || /\b(files?|memory)\b/.test(text),
		showSkills: showAll || /\bskills?\b/.test(text),
		showMessages: showAll || /\bmessages?\b/.test(text),
	};
}

export function hasExpandedDetails(flags: ContextFlags): boolean {
	return (
		flags.showAll ||
		flags.showTools ||
		flags.showMcp ||
		flags.showFiles ||
		flags.showSkills ||
		flags.showMessages
	);
}

export function withAllFlags(report: ContextReport, expandAll: boolean): ContextReport {
	const flags: ContextFlags = {
		showAll: expandAll,
		showTools: expandAll,
		showMcp: expandAll,
		showFiles: expandAll,
		showSkills: expandAll,
		showMessages: expandAll,
	};
	return {
		...report,
		commandLabel: expandAll ? "/context all" : "/context",
		flags,
	};
}

// ---------------------------------------------------------------------------
// Conversation accounting
// ---------------------------------------------------------------------------

type Projection = { entries: Array<{ messages: readonly EstimatableMessage[] }> };

/** Allocate integer totals recursively, preserving every parent/child sum. */
export function allocateStats(stats: Stat[], total: number): Stat[] {
	const allocations = segmentWidths(
		stats.map((stat) => stat.tokens),
		total,
	);
	return stats.map((stat, index) => ({
		...stat,
		tokens: allocations[index]!,
		children: stat.children && allocateStats(stat.children, allocations[index]!),
	}));
}

function allocateDetailItems<T extends DetailItem>(items: T[], total: number): T[] {
	if (items.length === 0) return [];
	const allocations = segmentWidths(
		items.map((item) => item.tokens),
		total,
	);
	return items.map((item, index) => ({ ...item, tokens: allocations[index]! }));
}

function group(label: string, color: ThemeColor, children: Stat[], detail?: Stat["detail"]): Stat {
	return { label, color, tokens: children.reduce((sum, child) => sum + child.tokens, 0), children, detail };
}

function addTool(tools: Map<string, number>, name: string, tokens: number): void {
	tools.set(name, (tools.get(name) ?? 0) + tokens);
}

function toolStats(tools: Map<string, number>, color: ThemeColor): Stat[] {
	return [...tools]
		.sort(([a], [b]) => compareNames(a, b))
		.map(([label, tokens]) => ({ label, tokens, color }));
}

function compareNames(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function collectConversation(projection: Projection): Stat {
	let user = 0;
	let reasoning = 0;
	let text = 0;
	let images = 0;
	let other = 0;
	let summaries = 0;
	const calls = new Map<string, number>();
	const results = new Map<string, number>();

	for (const entry of projection.entries) {
		for (const message of entry.messages) {
			let tokens = countMessage(message);
			if (
				(message.role === "user" || message.role === "toolResult" || message.role === "custom") &&
				Array.isArray(message.content)
			) {
				const content = message.content.filter((block) => block.type !== "image");
				if (content.length !== message.content.length) {
					const nonImageTokens = countMessage({ ...message, content });
					images += tokens - nonImageTokens;
					tokens = nonImageTokens;
				}
			}
			switch (message.role) {
				case "user":
					user += tokens;
					break;
				case "assistant": {
					let thinkingChars = 0;
					let textChars = 0;
					const callChars = new Map<string, number>();
					for (const block of message.content) {
						if (block.type === "thinking") thinkingChars += block.thinking.length;
						else if (block.type === "text") textChars += block.text.length;
						else if (block.type === "toolCall") {
							addTool(callChars, block.name, block.name.length + safeJson(block.arguments).length);
						}
					}
					const split = allocateStats(
						[
							{ label: "Reasoning", tokens: thinkingChars, color: COLORS.assistant },
							{ label: "Text", tokens: textChars, color: COLORS.assistant },
							group("Tool calls", COLORS.tools, toolStats(callChars, COLORS.tools)),
						],
						tokens,
					);
					reasoning += split[0]!.tokens;
					text += split[1]!.tokens;
					for (const call of split[2]!.children!) addTool(calls, call.label, call.tokens);
					break;
				}
				case "toolResult":
					addTool(results, message.toolName, tokens);
					break;
				case "bashExecution":
				case "custom":
					other += tokens;
					break;
				case "branchSummary":
				case "compactionSummary":
					summaries += tokens;
					break;
			}
		}
	}

	const assistant = group(
		"Assistant",
		COLORS.assistant,
		[
			{ label: "Reasoning", tokens: reasoning, color: COLORS.assistant },
			{ label: "Text", tokens: text, color: COLORS.assistant },
			group("Tool calls", COLORS.tools, toolStats(calls, COLORS.tools), "calls"),
		].filter((stat) => stat.tokens > 0),
	);
	return group(
		"Messages",
		COLORS.messages,
		[
			{ label: "User", tokens: user, color: COLORS.user },
			assistant,
			group("Tool results", COLORS.toolResults, toolStats(results, COLORS.toolResults), "results"),
			{ label: "Images", tokens: images, color: COLORS.images },
			{ label: "Other", tokens: other, color: COLORS.other },
			{ label: "Summaries", tokens: summaries, color: COLORS.summary },
		].filter((stat) => stat.tokens > 0),
	);
}

/** Rank allocated counts without changing the accounting tree. */
export function rankTools(items: DetailItem[]): DetailItem[] {
	return [...items].sort((a, b) => b.tokens - a.tokens || compareNames(a.label, b.label));
}

// ---------------------------------------------------------------------------
// Compaction & System Prompt Collection
// ---------------------------------------------------------------------------

function asNonNegativeSafeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function resolveCompactionBudget(
	pi: Pick<ExtensionAPI, "getSettings">,
	model: { provider: string; id: string } | undefined,
	window: number,
): CompactionBudget {
	const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
	const compaction = settings?.compaction;
	const enabled = compaction?.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled;
	const modelKey = model ? `${model.provider}/${model.id}` : undefined;
	const rawOverrides = compaction?.modelOverrides;
	const override =
		modelKey && rawOverrides && typeof rawOverrides === "object"
			? (rawOverrides as Record<string, { reserveTokens?: unknown; keepRecentTokens?: unknown } | undefined>)[
					modelKey
				]
			: undefined;

	const reserveTokens =
		asNonNegativeSafeInt(override?.reserveTokens) ??
		asNonNegativeSafeInt(compaction?.reserveTokens) ??
		DEFAULT_COMPACTION_SETTINGS.reserveTokens;
	const keepRecentTokens =
		asNonNegativeSafeInt(override?.keepRecentTokens) ??
		asNonNegativeSafeInt(compaction?.keepRecentTokens) ??
		DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;

	const bufferTokens = enabled && window > 0 ? Math.min(window, reserveTokens) : 0;
	const thresholdTokens = Math.max(0, window - bufferTokens);

	return {
		enabled,
		reserveTokens,
		keepRecentTokens,
		bufferTokens,
		thresholdTokens,
	};
}

interface CollectedSystem {
	systemTokens: number;
	memoryTokens: number;
	skillsTokens: number;
	mcpInstructionsTokens: number;
}

function extractContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block) =>
			block && typeof block === "object" && (block as { type?: unknown }).type === "text"
				? [String((block as { text?: unknown }).text ?? "")]
				: [],
		)
		.join("\n");
}

function renderProjectContextXml(files: Array<{ path: string; content: string }>): string {
	if (files.length === 0) return "";
	const body = [
		"Project-specific instructions and guidelines:",
		...files.map(({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`),
	].join("\n\n");
	return `<project_context>\n${body}\n</project_context>`;
}

export function collectSystemSections(
	ctx: Pick<ExtensionCommandContext, "getSystemPrompt">,
	opts: BuildSystemPromptOptions,
	projection: { entries: Array<{ messages: readonly unknown[] }> },
	hasMcpContext: boolean,
): CollectedSystem {
	const contentParts: string[] = [];
	const replayedSections = new Map<string, string>();
	let sawSystemMessage = false;

	// Replay every transcript system message in order: later messages patch
	// sections by name (string replaces, null deletes) and append content.
	for (const projected of projection.entries) {
		for (const raw of projected.messages) {
			const message = raw as { role?: string; content?: unknown; sections?: unknown };
			if (message.role !== "system") continue;
			sawSystemMessage = true;
			const text = extractContentText(message.content);
			if (text.length > 0) contentParts.push(text);
			if (message.sections && typeof message.sections === "object") {
				for (const [name, value] of Object.entries(message.sections as Record<string, unknown>)) {
					if (value === null) replayedSections.delete(name);
					else if (typeof value === "string") replayedSections.set(name, value);
				}
			}
		}
	}

	if (!sawSystemMessage) {
		// Turn 0 (no transcript system message yet): reconstruct from live options.
		if (opts.forceSystemPrompt !== undefined) {
			return {
				systemTokens: textTokens(opts.forceSystemPrompt),
				memoryTokens: 0,
				skillsTokens: 0,
				mcpInstructionsTokens: 0,
			};
		}
		const fullTokens = textTokens(ctx.getSystemPrompt());
		const contextFiles = opts.contextFiles ?? [];
		const memoryTokens = contextFiles.length > 0 ? textTokens(renderProjectContextXml(contextFiles)) : 0;

		const selectedTools = opts.selectedTools ?? ["read", "bash", "edit", "write"];
		const hiddenSet = new Set(opts.hiddenTools ?? []);
		const declaredTools = selectedTools.filter((name) => !hiddenSet.has(name));
		const readers: Array<"read" | "bash"> = ["read", "bash"];
		const readTool =
			readers.find((tool) => declaredTools.includes(tool)) ??
			(readers.some((tool) => selectedTools.includes(tool)) ? "indirect" : undefined);
		const promptSkills = (opts.skills ?? []).filter((skill) => !skill.disableModelInvocation);
		const skillsBody = readTool && promptSkills.length > 0 ? formatSkillsForPrompt(promptSkills, readTool).trim() : "";
		const skillsTokens = skillsBody ? textTokens(`<skills>\n${skillsBody}\n</skills>`) : 0;

		let mcpInstructionsTokens = 0;
		for (const [name, body] of Object.entries(opts.sections ?? {})) {
			if (!body) continue;
			if (name === "mcp_servers" || (name === "codemode" && hasMcpContext)) {
				mcpInstructionsTokens += textTokens(`<${name}>\n${body}\n</${name}>`);
			}
		}

		const systemTokens = Math.max(0, fullTokens - memoryTokens - skillsTokens - mcpInstructionsTokens);
		return { systemTokens, memoryTokens, skillsTokens, mcpInstructionsTokens };
	}

	let systemTokens = contentParts.length > 0 ? textTokens(contentParts.join("\n\n")) : 0;
	let memoryTokens = 0;
	let skillsTokens = 0;
	let mcpInstructionsTokens = 0;

	for (const [name, text] of replayedSections) {
		if (!text) continue;
		const tokens = textTokens(text);
		if (name === "project_context") memoryTokens += tokens;
		else if (name === "skills") skillsTokens += tokens;
		else if (name === "mcp_servers" || (name === "codemode" && hasMcpContext)) mcpInstructionsTokens += tokens;
		else systemTokens += tokens;
	}

	return { systemTokens, memoryTokens, skillsTokens, mcpInstructionsTokens };
}

function isMcpTool(tool: Pick<ToolInfo, "name" | "namespace">): boolean {
	return Boolean(tool.namespace) || tool.name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(tool.name);
}

export function formatDisplayPath(filePath: string, cwd: string | undefined, home = homedir()): string {
	if (!filePath) return filePath;
	const resolvedFile = resolve(filePath);
	if (cwd) {
		const resolvedCwd = resolve(cwd);
		const rel = relative(resolvedCwd, resolvedFile);
		if (rel === "") return ".";
		if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
			return rel.replace(/\\/g, "/");
		}
	}
	if (home) {
		const resolvedHome = resolve(home);
		const relHome = relative(resolvedHome, resolvedFile);
		if (relHome === "") return "~";
		if (relHome !== ".." && !relHome.startsWith(`..${sep}`) && !isAbsolute(relHome)) {
			return `~/${relHome.replace(/\\/g, "/")}`;
		}
	}
	return filePath;
}

function cleanPackageLabel(source: string): string {
	return source.replace(/^(npm:|git:|https?:\/\/)/, "").trim() || "package";
}

export function classifySkillGroup(sourceInfo: SourceInfo | undefined): string {
	if (!sourceInfo) return "User";
	if (sourceInfo.source === "builtin" || sourceInfo.path?.startsWith("builtin:")) return "Built-in";
	if (sourceInfo.origin === "package") return `Package (${cleanPackageLabel(sourceInfo.source)})`;
	if (sourceInfo.scope === "project") return "Project";
	if (sourceInfo.scope === "temporary") return "Temporary";
	return "User";
}

function classifySystemToolGroup(sourceInfo: SourceInfo | undefined): string {
	if (!sourceInfo) return "Extension";
	if (sourceInfo.source === "builtin" || sourceInfo.path?.startsWith("builtin:")) return "Built-in";
	return "Extension";
}

export async function collectReport(
	ctx: ExtensionCommandContext,
	pi: ExtensionAPI,
	flags: ContextFlags = parseContextFlags(""),
	rawArgs = "",
): Promise<ContextReport> {
	const usage = ctx.getContextUsage();
	const model = ctx.model;
	const window =
		usage?.contextWindow ?? (model as { contextWindow?: number } | undefined)?.contextWindow ?? 0;
	const opts = ctx.getSystemPromptOptions();
	const projection = ctx.sessionManager.buildSessionProjection();

	const allTools = pi.getAllTools();
	const pendingMcp =
		typeof pi.getPendingNamespaces === "function" &&
		pi.getPendingNamespaces().some(({ namespace }) => namespace.name.startsWith("mcp__"));
	const registeredMcp = typeof pi.getMcpServers === "function" && pi.getMcpServers().length > 0;
	const hasMcpContext = pendingMcp || registeredMcp || allTools.some((tool) => isMcpTool(tool));

	const system = collectSystemSections(ctx, opts, projection, hasMcpContext);
	const compaction = resolveCompactionBudget(pi, model, window);

	// Tool declarations: only active, non-hidden tools carry JSON schema in the request.
	const hiddenTools = new Set(opts.hiddenTools ?? []);
	const declaredTools = new Set(pi.getActiveTools().filter((name) => !hiddenTools.has(name)));

	const rawSystemTools: GroupedDetailItem[] = [];
	const rawMcpTools: DetailItem[] = [];
	let systemToolTokens = 0;
	let mcpToolTokens = 0;

	for (const tool of allTools) {
		const isDeclared = declaredTools.has(tool.name);
		if (!isDeclared && tool.exposure === "hidden") continue;

		const schemaTokens =
			textTokens(tool.name) +
			textTokens(tool.description) +
			textTokens(safeJson(tool.parameters)) +
			16;

		if (isMcpTool(tool)) {
			const tokens = isDeclared ? schemaTokens : 0;
			rawMcpTools.push({ label: tool.name, tokens, approx: isDeclared });
			mcpToolTokens += tokens;
		} else if (isDeclared) {
			rawSystemTools.push({
				label: tool.name,
				tokens: schemaTokens,
				approx: true,
				group: classifySystemToolGroup(tool.sourceInfo),
			});
			systemToolTokens += schemaTokens;
		}
	}

	rawMcpTools.sort((a, b) => compareNames(a.label, b.label));
	rawSystemTools.sort((a, b) => b.tokens - a.tokens || compareNames(a.label, b.label));

	const rawFiles: DetailItem[] = (opts.contextFiles ?? []).map((file) => ({
		label: formatDisplayPath(file.path, ctx.cwd),
		tokens: textTokens(`<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`),
	}));

	const rawSkills: GroupedDetailItem[] = (opts.skills ?? []).map((skill: Skill) => ({
		label: skill.name,
		tokens: skill.disableModelInvocation
			? 0
			: textTokens(
					`<skill>\n  <name>${skill.name}</name>\n  <description>${skill.description}</description>\n  <location>${skill.filePath}</location>\n</skill>`,
				),
		approx: !skill.disableModelInvocation,
		group: classifySkillGroup(skill.sourceInfo),
	}));
	rawSkills.sort((a, b) => b.tokens - a.tokens || compareNames(a.label, b.label));

	const rawMessages = collectConversation(projection);

	const rawStats: Stat[] = [];
	const add = (label: string, tokens: number, color: ThemeColor, children?: Stat[]) => {
		if (tokens > 0) rawStats.push({ label, tokens, color, children });
	};

	add("System prompt", system.systemTokens, COLORS.system);
	add("System tools", systemToolTokens, COLORS.tools);
	add("MCP server instructions", system.mcpInstructionsTokens, COLORS.mcpInstructions);
	add("MCP tools", mcpToolTokens, COLORS.mcpTools);
	add("Memory files", system.memoryTokens, COLORS.memory);
	add("Skills", system.skillsTokens, COLORS.skills);
	if (rawMessages.tokens > 0) rawStats.push(rawMessages);

	const estimated = rawStats.reduce((sum, stat) => sum + stat.tokens, 0);
	const usedKnown = usage?.tokens != null;
	const used = usage?.tokens ?? estimated;
	if (estimated === 0 && used > 0) add("Unattributed", used, COLORS.other);
	const stats = allocateStats(rawStats, used);

	const allocatedMessages =
		stats.find((stat) => stat.label === "Messages") ??
		({ label: "Messages", tokens: 0, color: COLORS.messages, children: [] } as Stat);

	const memoryCategory = stats.find((stat) => stat.label === "Memory files");
	const files =
		rawFiles.length === 0
			? []
			: memoryCategory
				? allocateDetailItems(rawFiles, memoryCategory.tokens)
				: rawFiles.map((file) => ({ ...file, approx: true }));

	const systemToolsCategory = stats.find((stat) => stat.label === "System tools");
	const systemTools =
		rawSystemTools.length === 0
			? []
			: systemToolsCategory
				? allocateDetailItems(rawSystemTools, systemToolsCategory.tokens)
				: rawSystemTools;

	const mcpToolsCategory = stats.find((stat) => stat.label === "MCP tools");
	const declaredMcpIndices = rawMcpTools
		.map((item, idx) => (item.tokens > 0 ? idx : -1))
		.filter((idx) => idx >= 0);
	const mcpTools = [...rawMcpTools];
	if (declaredMcpIndices.length > 0 && mcpToolsCategory) {
		const allocatedDeclaredMcp = allocateDetailItems(
			declaredMcpIndices.map((idx) => rawMcpTools[idx]!),
			mcpToolsCategory.tokens,
		);
		declaredMcpIndices.forEach((idx, i) => {
			mcpTools[idx] = allocatedDeclaredMcp[i]!;
		});
	}

	const skillsCategory = stats.find((stat) => stat.label === "Skills");
	const skills =
		rawSkills.length === 0
			? []
			: skillsCategory
				? rawSkills
				: rawSkills.map((skill) => ({ ...skill, tokens: 0, approx: false }));

	const free = Math.max(0, window - used - compaction.bufferTokens);
	const modelId = model ? model.id : "no model selected";
	const modelLabel = model ? `${model.provider}/${model.id}` : "no model selected";
	const trimmedArgs = rawArgs.trim();
	const commandLabel = trimmedArgs ? `/context ${trimmedArgs}` : flags.showAll ? "/context all" : "/context";

	return {
		commandLabel,
		modelId,
		modelLabel,
		window,
		used,
		usedKnown,
		free,
		compaction,
		stats,
		messages: allocatedMessages,
		files,
		skills,
		systemTools,
		mcpTools,
		counts: {
			systemTools: systemTools.length,
			mcpTools: mcpTools.length,
			memoryFiles: files.length,
			skills: skills.length,
		},
		flags,
	};
}

// ---------------------------------------------------------------------------
// Formatting & 20x10 Wafer Grid
// ---------------------------------------------------------------------------

export interface Palette {
	fg(color: ThemeColor, text: string): string;
	bold(text: string): string;
}

export function themePalette(theme: Theme): Palette {
	return {
		fg: (color, text) => theme.fg(color, text),
		bold: (text) => theme.bold(text),
	};
}

export const plainPalette: Palette = {
	fg: (_color, text) => text,
	bold: (text) => text,
};

export function fmtTokens(value: number): string {
	const n = Math.max(0, Math.round(value));
	if (n < 1000) return String(n);
	if (n < 999_950) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

export function fmtPercent(tokens: number, window: number): string {
	if (window <= 0) return "—";
	if (tokens <= 0) return "0%";
	const pct = (tokens / window) * 100;
	if (pct < 0.05) return "<0.1%";
	if (pct < 0.95) return `${pct.toFixed(1)}%`;
	return `${Math.round(pct)}%`;
}

/** Largest-remainder integer allocation summing strictly to `totalWidth`. */
export function segmentWidths(tokens: number[], totalWidth: number): number[] {
	const total = tokens.reduce((sum, value) => sum + Math.max(0, value), 0);
	if (total <= 0 || totalWidth <= 0) return tokens.map(() => 0);
	const exact = tokens.map((value) => (Math.max(0, value) / total) * totalWidth);
	const widths = exact.map((value) => Math.floor(value));
	const leftover = totalWidth - widths.reduce((sum, value) => sum + value, 0);
	const order = exact
		.map((value, index) => ({ index, fraction: value - Math.floor(value) }))
		.sort((a, b) => b.fraction - a.fraction || a.index - b.index);
	for (let i = 0; i < leftover; i++) {
		const index = order[i % order.length]!.index;
		widths[index] = (widths[index] ?? 0) + 1;
	}
	return widths;
}

export const GRID_COLS = 20;
export const GRID_ROWS = 10;
export const TOTAL_GRID_CELLS = GRID_COLS * GRID_ROWS; // 200 cells (0.5% per cell)

export interface WaferCell {
	glyph: "⛀" | "⛁" | "⛶" | "⛝";
	color: ThemeColor;
}

/**
 * Build the 200-cell (20x10) wafer grid:
 * - Non-zero used categories < 0.25% of window (< 0.5 cell) get 1 partial cell `⛀`.
 * - Used categories >= 0.25% of window get proportional full cells `⛁` (min 1).
 * - Free space gets `⛶` (`dim`).
 * - Remaining unconsumed autocompact buffer inside the window gets `⛝` (`muted`,
 *   or `warning` when used tokens have encroached into the buffer).
 */
export function buildWaferGrid(report: ContextReport): WaferCell[] {
	const window = report.window;
	if (window <= 0) {
		return Array.from({ length: TOTAL_GRID_CELLS }, () => ({ glyph: "⛶" as const, color: "dim" as ThemeColor }));
	}

	const halfCellTokens = window / (TOTAL_GRID_CELLS * 2); // 0.25% of window
	const usedCategories = report.stats.filter((stat) => stat.tokens > 0);
	const freeTokens = report.free;
	const configuredBuffer = report.compaction.bufferTokens;
	const effectiveBufferTokens = Math.max(
		0,
		Math.min(window, report.used + configuredBuffer) - Math.min(window, report.used),
	);
	const bufferEncroached = configuredBuffer > 0 && freeTokens === 0 && report.used > report.compaction.thresholdTokens;
	const bufferColor: ThemeColor = bufferEncroached ? "warning" : "muted";

	const usedBuckets = usedCategories.map((stat) => ({
		glyph: (stat.tokens < halfCellTokens ? "⛀" : "⛁") as WaferCell["glyph"],
		color: stat.color,
		tokens: stat.tokens,
		idealCells:
			stat.tokens < halfCellTokens
				? 1
				: Math.max(1, Math.round((stat.tokens / window) * TOTAL_GRID_CELLS)),
	}));

	let bufferCells =
		effectiveBufferTokens > 0
			? Math.min(TOTAL_GRID_CELLS, Math.max(1, Math.round((effectiveBufferTokens / window) * TOTAL_GRID_CELLS)))
			: 0;

	const idealUsedTotal = usedBuckets.reduce((sum, bucket) => sum + bucket.idealCells, 0);
	let usedCounts: number[];
	let freeCells = 0;

	if (idealUsedTotal + bufferCells <= TOTAL_GRID_CELLS) {
		// Normal path: every category and the autocompact buffer get their rounded
		// share of the full window; Free space absorbs the remainder.
		usedCounts = usedBuckets.map((bucket) => bucket.idealCells);
		freeCells = TOTAL_GRID_CELLS - idealUsedTotal - bufferCells;
	} else {
		// Tight / encroached path: free space is 0 (or rounded out); reconcile used
		// categories into the cells not occupied by the remaining buffer.
		if (usedBuckets.length > 0 && bufferCells === TOTAL_GRID_CELLS) {
			bufferCells = TOTAL_GRID_CELLS - 1;
		}
		const targetUsedCells = Math.max(0, TOTAL_GRID_CELLS - bufferCells);
		if (usedBuckets.length === 0 || targetUsedCells === 0) {
			usedCounts = usedBuckets.map(() => 0);
		} else if (targetUsedCells <= usedBuckets.length) {
			usedCounts = segmentWidths(
				usedBuckets.map((bucket) => bucket.tokens),
				targetUsedCells,
			);
		} else {
			// Give every non-zero category at least 1 cell, then allocate the rest proportionally.
			const extra = segmentWidths(
				usedBuckets.map((bucket) => bucket.tokens),
				targetUsedCells - usedBuckets.length,
			);
			usedCounts = extra.map((n) => 1 + n);
		}
	}

	const cells: WaferCell[] = [];
	for (let i = 0; i < usedBuckets.length; i++) {
		const bucket = usedBuckets[i]!;
		for (let c = 0; c < usedCounts[i]!; c++) {
			cells.push({ glyph: bucket.glyph, color: bucket.color });
		}
	}
	for (let c = 0; c < freeCells; c++) {
		cells.push({ glyph: "⛶", color: "dim" });
	}
	for (let c = 0; c < bufferCells; c++) {
		cells.push({ glyph: "⛝", color: bufferColor });
	}
	return cells;
}

function renderGridRows(cells: WaferCell[], palette: Palette): string[] {
	const rows: string[] = [];
	for (let r = 0; r < GRID_ROWS; r++) {
		const slice = cells.slice(r * GRID_COLS, (r + 1) * GRID_COLS);
		rows.push(slice.map((cell) => palette.fg(cell.color, cell.glyph)).join(" "));
	}
	return rows;
}

// ---------------------------------------------------------------------------
// Tree & Section Rendering
// ---------------------------------------------------------------------------

function formatCountUnit(count: number, singular: string, plural = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

function renderSummaryCounts(counts: ContextCounts): string {
	const parts: string[] = [];
	if (counts.systemTools > 0) parts.push(formatCountUnit(counts.systemTools, "tool"));
	if (counts.mcpTools > 0) parts.push(formatCountUnit(counts.mcpTools, "MCP tool"));
	if (counts.memoryFiles > 0) parts.push(formatCountUnit(counts.memoryFiles, "memory file"));
	if (counts.skills > 0) parts.push(formatCountUnit(counts.skills, "skill"));
	return parts.join(" · ");
}

function formatItemTokens(item: DetailItem): string {
	if (item.tokens <= 0) return "0 tokens";
	const prefix = item.approx ? "~" : "";
	return `${prefix}${fmtTokens(item.tokens)} ${Math.round(item.tokens) === 1 && !item.approx ? "token" : "tokens"}`;
}

function truncateMiddleOrLeft(text: string, max: number): string {
	if (max <= 0) return "";
	const width = visibleWidth(text);
	if (width <= max) return text;
	if (max <= 1) return "…";
	return `…${sliceByColumn(text, width - max + 1, max - 1, true)}`;
}

function renderTreeItems(
	items: DetailItem[],
	palette: Palette,
	width: number,
	indent = "",
): string[] {
	const lines: string[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const branch = i === items.length - 1 ? "└ " : "├ ";
		const suffix = `: ${formatItemTokens(item)}`;
		const prefixPlainWidth = visibleWidth(indent) + 2;
		const maxLabel = Math.max(4, width - prefixPlainWidth - visibleWidth(suffix));
		const label = truncateMiddleOrLeft(item.label, maxLabel);
		const styledSuffix = item.tokens <= 0 ? palette.fg("dim", suffix) : palette.fg("muted", suffix);
		lines.push(`${indent}${palette.fg("dim", branch)}${label}${styledSuffix}`);
	}
	return lines;
}

const GROUP_PRIORITY: Record<string, number> = {
	User: 0,
	Project: 1,
	"Built-in": 3,
	Extension: 4,
	Temporary: 5,
};

function sortGroupNames(groups: Iterable<string>): string[] {
	return [...groups].sort((a, b) => {
		const pa = GROUP_PRIORITY[a] ?? 2; // Package (...) sits between Project (1) and Built-in (3)
		const pb = GROUP_PRIORITY[b] ?? 2;
		return pa - pb || compareNames(a, b);
	});
}

function renderGroupedTreeSection(
	title: string,
	subtitle: string | undefined,
	items: GroupedDetailItem[],
	color: ThemeColor,
	palette: Palette,
	width: number,
): string[] {
	if (items.length === 0) return [];
	const lines: string[] = [""];
	const heading = subtitle
		? `${palette.bold(palette.fg(color, title))} ${palette.fg("dim", `· ${subtitle}`)}`
		: palette.bold(palette.fg(color, title));
	lines.push(heading);

	const byGroup = new Map<string, GroupedDetailItem[]>();
	for (const item of items) {
		const bucket = byGroup.get(item.group) ?? [];
		bucket.push(item);
		byGroup.set(item.group, bucket);
	}

	const groupNames = sortGroupNames(byGroup.keys());
	for (const groupName of groupNames) {
		lines.push("");
		lines.push(palette.bold(groupName));
		lines.push(...renderTreeItems(byGroup.get(groupName)!, palette, width));
	}
	return lines;
}

function renderFlatTreeSection(
	title: string,
	subtitle: string | undefined,
	items: DetailItem[],
	color: ThemeColor,
	palette: Palette,
	width: number,
): string[] {
	if (items.length === 0) return [];
	const heading = subtitle
		? `${palette.bold(palette.fg(color, title))} ${palette.fg("dim", `· ${subtitle}`)}`
		: palette.bold(palette.fg(color, title));
	return ["", heading, ...renderTreeItems(items, palette, width)];
}

function renderMessagesTreeSection(messages: Stat, palette: Palette, width: number): string[] {
	const children = messages.children ?? [];
	if (messages.tokens <= 0 || children.length === 0) return [];
	const lines: string[] = ["", palette.bold(palette.fg(COLORS.messages, "Messages"))];

	const walk = (nodes: Stat[], prefix: string) => {
		for (let i = 0; i < nodes.length; i++) {
			const node = nodes[i]!;
			const isLast = i === nodes.length - 1;
			const branch = isLast ? "└ " : "├ ";
			const suffix = `: ${fmtTokens(node.tokens)} ${Math.round(node.tokens) === 1 ? "token" : "tokens"} (${fmtPercent(node.tokens, messages.tokens)})`;
			const maxLabel = Math.max(4, width - visibleWidth(prefix) - 2 - visibleWidth(suffix));
			const label = truncateMiddleOrLeft(node.label, maxLabel);
			lines.push(`${prefix}${palette.fg("dim", branch)}${palette.fg(node.color, label)}${palette.fg("muted", suffix)}`);
			if (node.children && node.children.length > 0 && !node.detail) {
				walk(node.children, `${prefix}${palette.fg("dim", isLast ? "  " : "│ ")}`);
			}
		}
	};

	walk(children, "");
	return lines;
}

export interface RenderOptions {
	/** Omit the static `/context all to expand` footer line when an interactive control bar is rendered. */
	interactive?: boolean;
}

const LEFT_COL_WIDTH = 42; // 20 glyphs + 19 spaces = 39 + 3-space gutter = 42
const SIDE_BY_SIDE_MIN_WIDTH = 68;

export function renderLines(
	report: ContextReport,
	palette: Palette,
	width: number,
	options: RenderOptions = {},
): string[] {
	const safeWidth = Math.max(20, width);
	const lines: string[] = [];
	const push = (text = "") =>
		lines.push(visibleWidth(text) > safeWidth ? truncateToWidth(text, safeWidth, "…") : text);

	push(`${palette.fg("accent", "❯")} ${palette.bold(report.commandLabel)}`);
	push(palette.bold("Context usage"));

	if (report.window <= 0) {
		push(palette.fg("warning", "No context window available (no model selected)."));
		return lines;
	}

	const gridRows = renderGridRows(buildWaferGrid(report), palette);
	const bufferEncroached =
		report.compaction.bufferTokens > 0 &&
		report.free === 0 &&
		report.used > report.compaction.thresholdTokens;

	const rightLines: string[] = [
		palette.bold(report.modelId),
		palette.fg("muted", `${fmtTokens(report.used)}/${fmtTokens(report.window)} tokens (${fmtPercent(report.used, report.window)})`),
		"",
		palette.bold("Estimated tokens by category"),
	];

	for (const stat of report.stats) {
		rightLines.push(
			`${palette.fg(stat.color, "⛁")} ${stat.label}: ${fmtTokens(stat.tokens)} ${palette.fg("dim", `(${fmtPercent(stat.tokens, report.window)})`)}`,
		);
	}
	rightLines.push(
		`${palette.fg("dim", "⛶")} Free space: ${fmtTokens(report.free)} ${palette.fg("dim", `(${fmtPercent(report.free, report.window)})`)}`,
	);
	if (report.compaction.enabled && report.compaction.bufferTokens > 0) {
		const bufColor: ThemeColor = bufferEncroached ? "warning" : "muted";
		rightLines.push(
			`${palette.fg(bufColor, "⛝")} Autocompact buffer: ${fmtTokens(report.compaction.bufferTokens)} ${palette.fg("dim", `(${fmtPercent(report.compaction.bufferTokens, report.window)})`)}`,
		);
	}

	if (safeWidth >= SIDE_BY_SIDE_MIN_WIDTH) {
		const totalRows = Math.max(gridRows.length, rightLines.length);
		const blankLeft = " ".repeat(LEFT_COL_WIDTH);
		for (let i = 0; i < totalRows; i++) {
			const left = i < gridRows.length ? `${gridRows[i]!}   ` : blankLeft;
			const right = rightLines[i] ?? "";
			push(right ? `${left}${right}` : i < gridRows.length ? gridRows[i]! : "");
		}
	} else {
		for (const row of gridRows) push(row);
		push();
		for (const right of rightLines) push(right);
	}

	push();
	if (report.compaction.enabled) {
		const windowInfo = `${fmtTokens(report.compaction.thresholdTokens)} / ${fmtTokens(report.window)} tokens`;
		const statusSuffix = bufferEncroached ? ` ${palette.fg("warning", "(threshold exceeded)")}` : "";
		push(`${palette.fg("muted", "Auto-compact window:")}  ${windowInfo}${statusSuffix}`);
	} else {
		push(`${palette.fg("muted", "Auto-compact window:")}  ${palette.fg("dim", `disabled (${fmtTokens(report.window)} window)`)}`);
	}

	if (!report.usedKnown) {
		push(palette.fg("dim", "Post-compaction total pending next response; using raw chars/4 estimates."));
	}

	const expanded = hasExpandedDetails(report.flags);
	if (!expanded) {
		const countsLine = renderSummaryCounts(report.counts);
		if (countsLine) {
			push();
			push(palette.fg("muted", countsLine));
		}
		if (!options.interactive) {
			push(palette.fg("dim", "/context all to expand"));
		}
		return lines;
	}

	// Expanded tree sections (`/context all` or targeted subcommand filters)
	if (report.flags.showMcp && report.mcpTools.length > 0) {
		for (const line of renderFlatTreeSection("MCP tools", "/mcp", report.mcpTools, COLORS.mcpTools, palette, safeWidth)) {
			push(line);
		}
	}

	if (report.flags.showTools && report.systemTools.length > 0) {
		for (const line of renderGroupedTreeSection("System tools", undefined, report.systemTools, COLORS.tools, palette, safeWidth)) {
			push(line);
		}
	}

	if (report.flags.showTools) {
		const toolDetailNodes: Stat[] = [];
		const collectToolDetails = (nodes: Stat[]) => {
			for (const node of nodes) {
				if (node.detail && (node.children?.length ?? 0) > 0) toolDetailNodes.push(node);
				else if (node.children) collectToolDetails(node.children);
			}
		};
		collectToolDetails(report.messages.children ?? []);
		for (const detailNode of toolDetailNodes) {
			const ranked = rankTools(
				(detailNode.children ?? []).map((child) => ({ label: child.label, tokens: child.tokens })),
			);
			for (const line of renderFlatTreeSection(
				`${detailNode.label} (${ranked.length})`,
				undefined,
				ranked,
				detailNode.color,
				palette,
				safeWidth,
			)) {
				push(line);
			}
		}
	}

	if (report.flags.showFiles && report.files.length > 0) {
		for (const line of renderFlatTreeSection("Memory files", undefined, report.files, COLORS.memory, palette, safeWidth)) {
			push(line);
		}
	}

	if (report.flags.showSkills && report.skills.length > 0) {
		for (const line of renderGroupedTreeSection("Skills", undefined, report.skills, COLORS.skills, palette, safeWidth)) {
			push(line);
		}
	}

	if (report.flags.showMessages && report.messages.tokens > 0) {
		for (const line of renderMessagesTreeSection(report.messages, palette, safeWidth)) {
			push(line);
		}
	}

	return lines;
}

// ---------------------------------------------------------------------------
// Inline Dock (/context) & Message-Panel Custom Entry (/context all)
// ---------------------------------------------------------------------------

export const CONTEXT_ENTRY_TYPE = "context-usage";
const MAX_RETAINED_REPORTS = 64;

interface ContextEntryRef {
	id: string | number;
}

function isContextAlive(ctx: ExtensionCommandContext): boolean {
	try {
		void ctx.hasUI;
		return true;
	} catch {
		return false;
	}
}

function createMessagePanelComponent(report: ContextReport, theme: Theme): Component {
	return {
		render(width: number): string[] {
			const pad = width > 24 ? " " : "";
			const innerWidth = Math.max(1, width - pad.length * 2);
			return renderLines(report, themePalette(theme), innerWidth).map((line) => (line ? `${pad}${line}` : ""));
		},
		invalidate(): void {},
	};
}

function clampLines(lines: string[], width: number): string[] {
	if (width <= 0) return lines.map(() => "");
	return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line));
}

function pickFittingText(width: number, candidates: string[]): string {
	for (const candidate of candidates) {
		if (visibleWidth(candidate) <= width) return candidate;
	}
	return truncateToWidth(candidates[candidates.length - 1] ?? "", Math.max(1, width), "…");
}

function openInlinePanel(ctx: ExtensionCommandContext, report: ContextReport): Promise<"close" | "expand"> {
	return ctx.ui.custom<"close" | "expand">((_tui, theme, _keybindings, done) => {
		let finished = false;
		const finish = (action: "close" | "expand") => {
			if (finished) return;
			finished = true;
			done(action);
		};
		const topContainer = new Container();
		topContainer.addChild(new Spacer(1));
		topContainer.addChild(new DynamicBorder((s: string) => theme.fg("border", s)));
		topContainer.addChild(new Spacer(1));

		return {
			render(width: number): string[] {
				const safeWidth = Math.max(1, width);
				const topLines = clampLines(topContainer.render(safeWidth), safeWidth);
				const bodyLines = renderLines(report, themePalette(theme), safeWidth, { interactive: true });
				const helpLine = theme.fg(
					"dim",
					pickFittingText(safeWidth, [
						"[a] /context all to expand  [q/Esc] close",
						"[a] expand  [q] close",
						"[q] close",
					]),
				);
				const bottomBorder = theme.fg("border", "─".repeat(safeWidth));

				return clampLines([...topLines, ...bodyLines, "", helpLine, "", bottomBorder], safeWidth);
			},
			invalidate(): void {
				topContainer.invalidate();
			},
			handleInput(data: string): void {
				if (
					matchesKey(data, "escape") ||
					matchesKey(data, "return") ||
					matchesKey(data, "q") ||
					matchesKey(data, "shift+q") ||
					matchesKey(data, "ctrl+c")
				) {
					finish("close");
					return;
				}

				if (matchesKey(data, "a") || matchesKey(data, "shift+a") || matchesKey(data, "tab")) {
					finish("expand");
				}
			},
			dispose(): void {
				finish("close");
			},
		};
	});
}

// ---------------------------------------------------------------------------
// Extension Entry Point
// ---------------------------------------------------------------------------

export default function contextExtension(pi: ExtensionAPI) {
	// Keep expanded snapshots in process memory only (keyed by randomUUID so `/reload`, `/resume`,
	// and `/fork` never collide with historical entry IDs) so TUI message-panel entries never bloat
	// persisted session JSONL or re-render stale dumps on /resume.
	const reportsById: Map<string | number, ContextReport> = ((
		globalThis as { __piContextReports?: Map<string | number, ContextReport> }
	).__piContextReports ??= new Map());

	const appendToMessagePanel = (report: ContextReport): void => {
		const id = randomUUID();
		reportsById.set(id, report);
		while (reportsById.size > MAX_RETAINED_REPORTS) {
			const oldest = reportsById.keys().next().value;
			if (oldest === undefined) break;
			reportsById.delete(oldest);
		}
		pi.appendEntry<ContextEntryRef>(CONTEXT_ENTRY_TYPE, { id });
	};

	if (typeof pi.on === "function") {
		pi.on("session_shutdown", (event) => {
			if (event.reason !== "reload") {
				reportsById.clear();
			}
		});
	}

	pi.registerEntryRenderer<ContextEntryRef>(CONTEXT_ENTRY_TYPE, (entry, _options, theme) => {
		const id = entry.data?.id;
		const report = typeof id === "string" || typeof id === "number" ? reportsById.get(id) : undefined;
		if (!report) return undefined;
		return createMessagePanelComponent(report, theme);
	});

	pi.registerCommand("context", {
		description: "Show how the model's context window is being used",
		getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
			const query = prefix.trim().toLowerCase();
			const matched = SUBCOMMANDS.filter((item) => item.value.startsWith(query));
			return matched.length > 0 ? matched : null;
		},
		handler: async (args, ctx) => {
			try {
				const rawArgs = args ?? "";
				const flags = parseContextFlags(rawArgs);
				const report = await collectReport(ctx, pi, flags, rawArgs);
				if (!isContextAlive(ctx)) return;

				if (ctx.mode === "tui" && ctx.hasUI) {
					if (hasExpandedDetails(report.flags)) {
						appendToMessagePanel(report);
						return;
					}
					const action = await openInlinePanel(ctx, report);
					if (action === "expand" && isContextAlive(ctx)) {
						const expanded = await collectReport(ctx, pi, parseContextFlags("all"), "all");
						if (isContextAlive(ctx)) {
							appendToMessagePanel(expanded);
						}
					}
					return;
				}

				const text = renderLines(report, plainPalette, 100).join("\n");
				if (ctx.hasUI) {
					ctx.ui.notify(text, "info");
				} else {
					console.log(text);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				try {
					if (ctx.hasUI) {
						ctx.ui.notify(`/context failed: ${message}`, "error");
					}
				} catch {
					// Ignore stale context after reload or session replacement.
				}
			}
		},
	});
}
