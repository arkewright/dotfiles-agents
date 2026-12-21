import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import contextExtension, {
	CONTEXT_ENTRY_TYPE,
	TOTAL_GRID_CELLS,
	buildWaferGrid,
	classifySkillGroup,
	collectConversation,
	collectReport,
	collectSystemSections,
	fmtPercent,
	fmtTokens,
	formatDisplayPath,
	parseContextFlags,
	plainPalette,
	renderLines,
	resolveCompactionBudget,
} from "../index.ts";

test("fmtTokens and fmtPercent match compact k/m and <0.1% / sub-1% / integer-% rules", () => {
	assert.equal(fmtTokens(0), "0");
	assert.equal(fmtTokens(1), "1");
	assert.equal(fmtTokens(42), "42");
	assert.equal(fmtTokens(931), "931");
	assert.equal(fmtTokens(1200), "1.2k");
	assert.equal(fmtTokens(24_300), "24.3k");
	assert.equal(fmtTokens(32_768), "32.8k");
	assert.equal(fmtTokens(33_000), "33k");
	assert.equal(fmtTokens(942_700), "942.7k");
	assert.equal(fmtTokens(967_232), "967.2k");
	assert.equal(fmtTokens(1_000_000), "1m");
	assert.equal(fmtTokens(1_048_576), "1m");
	assert.equal(fmtTokens(2_000_000), "2m");

	const win = 1_000_000;
	assert.equal(fmtPercent(0, win), "0%");
	assert.equal(fmtPercent(1, win), "<0.1%");
	assert.equal(fmtPercent(42, win), "<0.1%");
	assert.equal(fmtPercent(931, win), "0.1%");
	assert.equal(fmtPercent(1200, win), "0.1%");
	assert.equal(fmtPercent(3700, win), "0.4%");
	assert.equal(fmtPercent(9600, win), "1%"); // avoids "1.0%"
	assert.equal(fmtPercent(14_200, win), "1%");
	assert.equal(fmtPercent(24_300, win), "2%");
	assert.equal(fmtPercent(33_000, win), "3%");
	assert.equal(fmtPercent(942_700, win), "94%");
	assert.equal(fmtPercent(100, 0), "—");
});

test("resolveCompactionBudget honors modelOverrides, reserveTokens, and enabled=false", () => {
	const model = { provider: "cpa", id: "gemini-4-carbon" };

	// Default 16384
	const def = resolveCompactionBudget({ getSettings: () => ({}) }, model, 1_000_000);
	assert.equal(def.enabled, true);
	assert.equal(def.reserveTokens, 16_384);
	assert.equal(def.bufferTokens, 16_384);
	assert.equal(def.thresholdTokens, 1_000_000 - 16_384);

	// Global reserveTokens = 32768
	const globalCfg = resolveCompactionBudget(
		{ getSettings: () => ({ compaction: { reserveTokens: 32_768 } }) },
		model,
		1_000_000,
	);
	assert.equal(globalCfg.bufferTokens, 32_768);
	assert.equal(globalCfg.thresholdTokens, 967_232);

	// Model override beats global
	const overridden = resolveCompactionBudget(
		{
			getSettings: () => ({
				compaction: {
					reserveTokens: 32_768,
					modelOverrides: { "cpa/gemini-4-carbon": { reserveTokens: 100_000 } },
				},
			}),
		},
		model,
		1_000_000,
	);
	assert.equal(overridden.bufferTokens, 100_000);
	assert.equal(overridden.thresholdTokens, 900_000);

	// Disabled auto-compaction removes reserved buffer
	const disabled = resolveCompactionBudget(
		{ getSettings: () => ({ compaction: { enabled: false, reserveTokens: 32_768 } }) },
		model,
		1_000_000,
	);
	assert.equal(disabled.enabled, false);
	assert.equal(disabled.bufferTokens, 0);
	assert.equal(disabled.thresholdTokens, 1_000_000);
});

test("collectSystemSections replays section patches and deletions without double-counting", () => {
	const projection = {
		entries: [
			{
				messages: [
					{
						role: "system",
						content: "",
						sections: {
							preamble: "A".repeat(400),
							model: "M".repeat(200),
							project_context: "P".repeat(800),
							skills: "S".repeat(600),
							mcp_servers: "I".repeat(400),
							obsolete: "X".repeat(1000),
						},
					},
				],
			},
			{
				messages: [
					{
						role: "system",
						content: "",
						sections: {
							// Replace model section with 80 chars (20 tokens), delete obsolete, add codemode
							model: "N".repeat(80),
							obsolete: null,
							codemode: "C".repeat(200),
						},
					},
				],
			},
		],
	};

	const res = collectSystemSections(
		{ getSystemPrompt: () => "" },
		{ cwd: "/work" },
		projection,
		true,
	);

	assert.equal(res.systemTokens, 100 + 20); // preamble (100) + replaced model (20), obsolete deleted
	assert.equal(res.memoryTokens, 200); // project_context (800/4)
	assert.equal(res.skillsTokens, 150); // skills (600/4)
	assert.equal(res.mcpInstructionsTokens, 100 + 50); // mcp_servers (100) + codemode (50)
});

test("buildWaferGrid produces 200 cells matching ⛀ (<0.25%), ⛁ (>=0.25%), ⛶ (free), and ⛝ (buffer)", () => {
	const report = {
		commandLabel: "/context",
		modelId: "gemini-4-carbon",
		modelLabel: "cpa/gemini-4-carbon",
		window: 1_000_000,
		used: 24_274,
		usedKnown: true,
		free: 1_000_000 - 24_274 - 33_000,
		compaction: {
			enabled: true,
			reserveTokens: 33_000,
			keepRecentTokens: 20_000,
			bufferTokens: 33_000,
			thresholdTokens: 967_000,
		},
		stats: [
			{ label: "System prompt", tokens: 1200, color: "accent" },
			{ label: "System tools", tokens: 1, color: "syntaxFunction" },
			{ label: "MCP server instructions", tokens: 931, color: "syntaxType" },
			{ label: "Custom", tokens: 42, color: "customMessageLabel" },
			{ label: "Memory files", tokens: 3700, color: "success" },
			{ label: "Skills", tokens: 4200, color: "mdLink" },
			{ label: "Messages", tokens: 14_200, color: "toolOutput" },
		],
		messages: { label: "Messages", tokens: 14_200, color: "toolOutput", children: [] },
		files: [],
		skills: [],
		systemTools: [],
		mcpTools: [],
		counts: { systemTools: 0, mcpTools: 0, memoryFiles: 0, skills: 0 },
		flags: parseContextFlags(""),
	};

	const grid = buildWaferGrid(report);
	assert.equal(grid.length, TOTAL_GRID_CELLS);

	const counts = { "⛀": 0, "⛁": 0, "⛶": 0, "⛝": 0 };
	for (const cell of grid) counts[cell.glyph]++;

	assert.equal(counts["⛀"], 4);
	assert.equal(counts["⛁"], 5);
	assert.equal(counts["⛶"], 184);
	assert.equal(counts["⛝"], 7);

	// Encroached buffer case: used = 980k, buffer = 33k -> free = 0, remaining buffer = 20k (4 cells)
	const encroached = buildWaferGrid({
		...report,
		used: 980_000,
		free: 0,
		stats: [{ label: "Messages", tokens: 980_000, color: "toolOutput" }],
	});
	assert.equal(encroached.length, TOTAL_GRID_CELLS);
	assert.equal(encroached.filter((c) => c.glyph === "⛶").length, 0);
	const bufCells = encroached.filter((c) => c.glyph === "⛝");
	assert.equal(bufCells.length, 4);
	assert.equal(bufCells[0].color, "warning");
});

function createMockHarness({ reserveTokens = 32_768, compactionEnabled = true } = {}) {
	const home = "/home/tester";
	const cwd = "/home/tester/project";

	const skills = [
		{
			name: "cpp-oop-style",
			description: "C++ OOP style guide ".repeat(30),
			filePath: `${home}/.agents/skills/cpp-oop-style/SKILL.md`,
			baseDir: `${home}/.agents/skills/cpp-oop-style`,
			sourceInfo: { path: `${home}/.agents/skills/cpp-oop-style/SKILL.md`, source: "auto", scope: "user", origin: "top-level" },
			disableModelInvocation: false,
		},
		{
			name: "img-gen",
			description: "Generate images ".repeat(15),
			filePath: `${home}/.pi/npm/img/SKILL.md`,
			baseDir: `${home}/.pi/npm/img`,
			sourceInfo: { path: `${home}/.pi/npm/img/SKILL.md`, source: "npm:gpt-image", scope: "user", origin: "package" },
			disableModelInvocation: false,
		},
		{
			name: "manual-only",
			description: "Only invoked explicitly",
			filePath: `${cwd}/.pi/skills/manual/SKILL.md`,
			baseDir: `${cwd}/.pi/skills/manual`,
			sourceInfo: { path: `${cwd}/.pi/skills/manual/SKILL.md`, source: "local", scope: "project", origin: "top-level" },
			disableModelInvocation: true,
		},
	];

	const contextFiles = [
		{ path: `${cwd}/AGENTS.md`, content: "Project rules ".repeat(200) },
	];

	const allTools = [
		{
			name: "read",
			description: "Read file contents",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			exposure: "direct",
			sourceInfo: { path: "builtin:read", source: "builtin", scope: "user", origin: "top-level" },
		},
		{
			name: "job_start",
			description: "Start a background job in tmux",
			parameters: { type: "object", properties: { command: { type: "string" } } },
			exposure: "direct",
			sourceInfo: { path: `${home}/.pi/agent/extensions/jobs/index.ts`, source: "auto", scope: "user", origin: "top-level" },
		},
		{
			name: "mcp__blender__execute_blender_code",
			description: "Execute python code inside Blender",
			parameters: { type: "object", properties: { code: { type: "string" } } },
			exposure: "codemode",
			namespace: { name: "mcp__blender", description: "Blender MCP" },
			sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "user", origin: "top-level" },
		},
		{
			name: "mcp__docs__search",
			description: "Search docs directly",
			parameters: { type: "object", properties: { query: { type: "string" } } },
			exposure: "direct",
			namespace: { name: "mcp__docs", description: "Docs MCP" },
			sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "user", origin: "top-level" },
		},
		{
			name: "mcp__old__withdrawn",
			description: "Withdrawn tool",
			parameters: { type: "object" },
			exposure: "hidden",
			namespace: { name: "mcp__old" },
			sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "user", origin: "top-level" },
		},
	];

	const projection = {
		entries: [
			{
				messages: [
					{
						role: "system",
						content: "",
						sections: {
							preamble: "System preamble ".repeat(120),
							project_context: `<project_context>${contextFiles[0].content}</project_context>`,
							skills: "<skills>catalog</skills>".repeat(80),
							codemode: "<codemode>mcp__blender</codemode>".repeat(40),
						},
					},
				],
			},
			{
				messages: [{ role: "user", content: "Inspect the project ".repeat(40) }],
			},
			{
				messages: [
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "Let me read AGENTS.md ".repeat(30) },
							{ type: "text", text: "Reading file now. ".repeat(20) },
							{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "AGENTS.md" } },
						],
					},
				],
			},
			{
				messages: [
					{
						role: "toolResult",
						toolCallId: "tc-1",
						toolName: "read",
						content: [{ type: "text", text: "File output ".repeat(100) }],
					},
				],
			},
		],
	};

	let registeredCommand;
	const entryRenderers = new Map();
	const appendedEntries = [];
	let customCall;
	const notifications = [];

	const pi = {
		registerCommand(name, definition) {
			assert.equal(name, "context");
			registeredCommand = definition;
		},
		registerEntryRenderer(customType, renderer) {
			entryRenderers.set(customType, renderer);
		},
		appendEntry(customType, data) {
			appendedEntries.push({ type: "custom", customType, data });
		},
		getSettings: () => ({
			compaction: {
				enabled: compactionEnabled,
				reserveTokens,
			},
		}),
		getActiveTools: () => ["read", "job_start", "mcp__docs__search"],
		getAllTools: () => allTools,
		getPendingNamespaces: () => [],
		getMcpServers: () => [],
	};

	contextExtension(pi);

	const fakeTheme = {
		fg: (_color, text) => text,
		bold: (text) => text,
	};

	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd,
		model: { provider: "cpa", id: "gemini-4-carbon", contextWindow: 1_000_000 },
		getContextUsage: () => ({ tokens: 25_000, contextWindow: 1_000_000, percent: 2.5 }),
		getSystemPrompt: () => "",
		getSystemPromptOptions: () => ({
			cwd,
			contextFiles,
			skills,
			selectedTools: ["read", "job_start", "mcp__docs__search"],
			hiddenTools: [],
		}),
		sessionManager: {
			buildSessionProjection: () => projection,
		},
		ui: {
			notify: (msg, level) => notifications.push({ msg, level }),
			custom: (factory, options) =>
				new Promise((resolve) => {
					let closed = false;
					let renderRequests = 0;
					const tui = {
						terminal: { rows: 24, columns: 100 },
						requestRender: () => {
							renderRequests++;
						},
					};
					Promise.resolve(
						factory(tui, fakeTheme, {}, (result) => {
							closed = true;
							resolve(result);
						}),
					).then((component) => {
						customCall = {
							component,
							options,
							tui,
							isClosed: () => closed,
							getRenderRequests: () => renderRequests,
						};
					});
				}),
		},
	};

	return {
		pi,
		ctx,
		fakeTheme,
		command: registeredCommand,
		entryRenderers,
		appendedEntries,
		getCustomCall: () => customCall,
		notifications,
		home,
		cwd,
	};
}

test("overview and /context all render wafer grid, autocompact window, counts, and tree details", async () => {
	const { pi, ctx, home, cwd } = createMockHarness({ reserveTokens: 32_768 });

	assert.equal(formatDisplayPath(`${cwd}/AGENTS.md`, cwd, home), "AGENTS.md");
	assert.equal(formatDisplayPath(`${home}/.pi/agent/AGENTS.md`, cwd, home), "~/.pi/agent/AGENTS.md");
	assert.equal(
		classifySkillGroup({ path: "x", source: "npm:gpt-image", scope: "user", origin: "package" }),
		"Package (gpt-image)",
	);

	// 1. Compact overview (/context)
	const overview = await collectReport(ctx, pi, parseContextFlags(""), "");
	const overviewLines = renderLines(overview, plainPalette, 100);
	const overviewText = overviewLines.join("\n");

	assert.match(overviewText, /❯ \/context\nContext usage/);
	assert.match(overviewText, /gemini-4-carbon/);
	assert.match(overviewText, /25k\/1m tokens \(3%\)/);
	assert.match(overviewText, /⛁ System prompt:/);
	assert.match(overviewText, /⛁ System tools:/);
	assert.match(overviewText, /⛁ MCP server instructions:/);
	assert.match(overviewText, /⛁ Memory files:/);
	assert.match(overviewText, /⛁ Skills:/);
	assert.match(overviewText, /⛁ Messages:/);
	assert.match(overviewText, /⛶ Free space: 942\.2k \(94%\)/);
	assert.match(overviewText, /⛝ Autocompact buffer: 32\.8k \(3%\)/);
	assert.match(overviewText, /Auto-compact window: {2}967\.2k \/ 1m tokens/);
	assert.match(overviewText, /2 tools · 2 MCP tools · 1 memory file · 3 skills/);
	assert.match(overviewText, /\/context all to expand/);
	assert.doesNotMatch(overviewText, /MCP tools · \/mcp/);

	// 2. Expanded (/context all)
	const expanded = await collectReport(ctx, pi, parseContextFlags("all"), "all");
	const expandedLines = renderLines(expanded, plainPalette, 100);
	const expandedText = expandedLines.join("\n");

	assert.match(expandedText, /❯ \/context all/);
	assert.match(expandedText, /MCP tools · \/mcp/);
	assert.match(expandedText, /├ mcp__blender__execute_blender_code: 0 tokens/);
	assert.match(expandedText, /└ mcp__docs__search: ~\d+ tokens/);
	assert.doesNotMatch(expandedText, /mcp__old__withdrawn/);

	assert.match(expandedText, /System tools[\s\S]*Built-in[\s\S]*└ read: ~\d+ tokens/);
	assert.match(expandedText, /Extension[\s\S]*└ job_start: ~\d+ tokens/);
	assert.match(expandedText, /Tool calls \(1\)[\s\S]*└ read:/);
	assert.match(expandedText, /Tool results \(1\)[\s\S]*└ read:/);

	assert.match(expandedText, /Memory files\n└ AGENTS\.md: \d+/);
	assert.match(expandedText, /Skills[\s\S]*User[\s\S]*└ cpp-oop-style: ~\d+ tokens/);
	assert.match(expandedText, /Project[\s\S]*└ manual-only: 0 tokens/);
	assert.match(expandedText, /Package \(gpt-image\)[\s\S]*└ img-gen: ~\d+ tokens/);
	assert.match(expandedText, /Messages[\s\S]*├ User:[\s\S]*├ Assistant:[\s\S]*│ ├ Reasoning:/);

	// 3. Narrow terminal (<68 cols) stacks without exceeding width
	const narrowLines = renderLines(overview, plainPalette, 48);
	for (const line of narrowLines) {
		assert.ok(visibleWidth(line) <= 48, `line exceeded 48 cols: ${line}`);
	}
});

test("/context mounts inline dock; [a] and /context all emit TUI-only entry to message panel", async () => {
	const { ctx, fakeTheme, command, entryRenderers, appendedEntries, getCustomCall } = createMockHarness();

	assert.deepEqual(
		command.getArgumentCompletions("s")?.map((item) => item.value),
		["skills"],
	);
	const renderer = entryRenderers.get(CONTEXT_ENTRY_TYPE);
	assert.ok(renderer, "Expected registerEntryRenderer for context-usage");

	// 1. Direct `/context all` goes straight to message panel (no dock opened)
	await command.handler("all", ctx);
	assert.equal(getCustomCall(), undefined, "/context all must not open the editor dock");
	assert.equal(appendedEntries.length, 1);
	assert.equal(appendedEntries[0].customType, CONTEXT_ENTRY_TYPE);
	assert.deepEqual(Object.keys(appendedEntries[0].data), ["id"]); // compact ephemeral ref only

	const renderedEntry = renderer(appendedEntries[0], { expanded: false }, fakeTheme);
	assert.ok(renderedEntry, "Expected message-panel component for live entry");
	const entryLines = renderedEntry.render(100);
	const entryText = entryLines.join("\n");
	assert.match(entryText, /❯ \/context all/);
	assert.match(entryText, /MCP tools · \/mcp/);
	assert.match(entryText, /Skills/);
	for (const line of entryLines) {
		assert.ok(visibleWidth(line) <= 100);
	}

	// Unknown/resumed entry id returns undefined so resumed sessions stay clean
	assert.equal(renderer({ type: "custom", customType: CONTEXT_ENTRY_TYPE, data: { id: 9999 } }, { expanded: false }, fakeTheme), undefined);

	// 2. `/context` opens inline editor-slot dock; pressing 'a' closes dock and appends `/context all` to message panel
	const pending = command.handler("", ctx);
	await new Promise((r) => setImmediate(r));
	const custom = getCustomCall();
	assert.ok(custom, "Expected ctx.ui.custom to be called for /context");
	assert.equal(custom.options, undefined, "Must mount inline in editor slot, not as a floating overlay");

	const initialFrame = custom.component.render(100).join("\n");
	assert.match(initialFrame, /─{20,}/);
	assert.match(initialFrame, /\[a\] \/context all to expand/);
	assert.doesNotMatch(initialFrame, /MCP tools · \/mcp/);

	// Press 'a' via Kitty CSI-u sequence -> closes dock and appends expanded report to message panel
	custom.component.handleInput("\x1b[97u");
	await pending;
	assert.equal(custom.isClosed(), true);
	assert.equal(appendedEntries.length, 2);
	const expandedFromDock = renderer(appendedEntries[1], { expanded: false }, fakeTheme).render(100).join("\n");
	assert.match(expandedFromDock, /❯ \/context all/);
	assert.match(expandedFromDock, /MCP tools · \/mcp/);

	// 3. `/context` closed with Kitty CSI-u 'q' appends nothing
	const pendingClose = command.handler("", ctx);
	await new Promise((r) => setImmediate(r));
	const customClose = getCustomCall();
	customClose.component.handleInput("\x1b[113u");
	await pendingClose;
	assert.equal(customClose.isClosed(), true);
	assert.equal(appendedEntries.length, 2);
});

test("collectConversation separates image tokens from user and toolResult roles", () => {
	const conv = collectConversation({
		entries: [
			{
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Look at screenshot ".repeat(20) },
							{ type: "image", data: "AAAA", mimeType: "image/png" },
						],
					},
				],
			},
		],
	});
	const userChild = conv.children?.find((c) => c.label === "User");
	const imageChild = conv.children?.find((c) => c.label === "Images");
	assert.ok(userChild && userChild.tokens > 0);
	assert.ok(imageChild && imageChild.tokens >= 1200);
	assert.equal(userChild.tokens + imageChild.tokens, conv.tokens);
});
