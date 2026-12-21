import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
	compositeRightTopBorder,
	createRecapEditorController,
	RECAP_PLACEHOLDER_TEXT,
} from "../editor.ts";
import {
	filterAndSortSessions,
	RecapSessionSelectorComponent,
} from "../resume-selector.ts";

const plainTheme = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
	borderColor: (text) => text,
};

const stubKeybindings = {
	matches: (data, binding) => {
		if (binding === "app.session.resume" && data === "\x12") return true;
		if (binding === "app.tools.expand" && data === "\x0f") return true; // Ctrl+O
		return false;
	},
	getKeys: (binding) => {
		const map = {
			"tui.input.tab": ["tab"],
			"app.session.toggleSort": ["ctrl+s"],
			"app.session.toggleNamedFilter": ["ctrl+n"],
			"app.session.delete": ["ctrl+d"],
			"app.session.togglePath": ["ctrl+p"],
			"app.tools.expand": ["ctrl+o"],
			"app.session.rename": ["ctrl+r"],
			"tui.select.confirm": ["enter"],
			"tui.select.cancel": ["esc"],
			"tui.input.submit": ["enter"],
		};
		return map[binding] ?? [];
	},
};

describe("compositeRightTopBorder & RecapEditorController", () => {
	test("embeds badge on the right top border while preserving exact column width and left/center content", () => {
		const width = 70;
		const idleBase = "─".repeat(width);
		const idleOut = compositeRightTopBorder({
			baseLine: idleBase,
			width,
			borderColor: (s) => s,
			badge: "Auth Token Fix",
		});
		assert.equal(visibleWidth(idleOut), width);
		assert.ok(idleOut.endsWith(" Auth Token Fix ──"));
		assert.ok(idleOut.startsWith("──────"));

		// Coexists with left working status and centered scroll label
		const workingBase = `── ⠋ Working... ${"─".repeat(12)} ↑ 3 more ${"─".repeat(width - 16 - 12 - 10)}`;
		assert.equal(visibleWidth(workingBase), width);
		const workingOut = compositeRightTopBorder({
			baseLine: workingBase,
			width,
			borderColor: (s) => s,
			badge: `⠹ ${RECAP_PLACEHOLDER_TEXT}`,
			compactFallbackBadge: "⠹",
		});
		assert.equal(visibleWidth(workingOut), width);
		assert.ok(workingOut.startsWith("── ⠋ Working... "));
		assert.ok(workingOut.includes(" ↑ 3 more "));
		assert.ok(workingOut.endsWith(` ⠹ ${RECAP_PLACEHOLDER_TEXT} ──`));
	});

	test("composes with another custom editor, animates ⠹ Recaping, and intercepts /resume", async () => {
		let sessionName;
		let recapping = false;
		let resumeCount = 0;
		let stashCalls = 0;
		let renderRequests = 0;

		const controller = createRecapEditorController({
			getSessionName: () => sessionName,
			isRecapping: () => recapping,
			onOpenResume: () => {
				resumeCount++;
				return true;
			},
		});

		let installedFactory = (_tui, _editorTheme, _kb) => ({
			borderColor: (s) => s,
			renderTopBorder: (w) => "─".repeat(w),
			handleInput(data) {
				if (data === "\x13") stashCalls++; // Ctrl+S from prompt-stash
			},
			setText() {},
			getText: () => "",
		});

		const ctx = {
			ui: {
				theme: plainTheme,
				getEditorComponent: () => installedFactory,
				setEditorComponent: (next) => {
					installedFactory = next;
				},
			},
		};

		controller.ensureInstalled(ctx);
		// Idempotent when called again (e.g. resources_discover)
		const afterFirst = installedFactory;
		controller.ensureInstalled(ctx);
		assert.equal(installedFactory, afterFirst);

		const tui = {
			terminal: { rows: 30, cols: 80 },
			requestRender: () => {
				renderRequests++;
			},
		};
		const editor = installedFactory(tui, { borderColor: (s) => s }, stubKeybindings);
		const submitted = [];
		editor.onSubmit = (text) => submitted.push(text);

		// Base editor shortcut still works
		editor.handleInput("\x13");
		assert.equal(stashCalls, 1);

		// Idle without session name -> plain border
		assert.equal(editor.renderTopBorder(50, 0), "─".repeat(50));

		// Recapping -> animated "⠹ Recaping" on right top border
		recapping = true;
		controller.syncState();
		const firstSpinBorder = stripTerminalSequences(editor.renderTopBorder(50, 0));
		assert.ok(firstSpinBorder.endsWith(` ⠹ ${RECAP_PLACEHOLDER_TEXT} ──`));

		const beforeTick = renderRequests;
		await new Promise((r) => setTimeout(r, 110));
		assert.ok(renderRequests > beforeTick, "spinner timer requests TUI redraws");
		const nextSpinBorder = stripTerminalSequences(editor.renderTopBorder(50, 0));
		assert.notEqual(nextSpinBorder, firstSpinBorder, "spinner frame advances");

		// Finished recapping -> displays session name and stops timer
		recapping = false;
		sessionName = "Recap Feature";
		controller.syncState();
		const settledTicks = renderRequests;
		await new Promise((r) => setTimeout(r, 110));
		assert.equal(renderRequests, settledTicks, "spinner timer stops once recapping completes");
		assert.ok(stripTerminalSequences(editor.renderTopBorder(50, 0)).endsWith(" Recap Feature ──"));

		// /resume submit & hotkey intercepted, normal prompts forwarded
		editor.onSubmit("/resume");
		assert.equal(resumeCount, 1);
		assert.deepEqual(submitted, []);

		editor.handleInput("\x12"); // app.session.resume
		assert.equal(resumeCount, 2);

		editor.onSubmit("hello agent");
		assert.deepEqual(submitted, ["hello agent"]);

		controller.dispose();
	});
});

describe("RecapSessionSelectorComponent (/resume page)", () => {
	const sampleSessions = [
		{
			path: "/tmp/s1.jsonl",
			id: "s1",
			cwd: "/work/app",
			name: "Refactor OAuth Client",
			description: "Migrated token refresh pipeline to exponential backoff.",
			created: new Date(Date.now() - 600_000),
			modified: new Date(Date.now() - 120_000),
			messageCount: 8,
			firstMessage: "refactor oauth",
			allMessagesText: "refactor oauth",
		},
		{
			path: "/tmp/s2.jsonl",
			id: "s2",
			cwd: "/work/app",
			name: "Fix TUI Layout",
			description: "Resolved wafer grid border alignment on narrow terminals.",
			created: new Date(Date.now() - 900_000),
			modified: new Date(Date.now() - 300_000),
			messageCount: 4,
			firstMessage: "fix tui",
			allMessagesText: "fix tui",
		},
	];

	test("defaults desc option to off, toggles description rows with Ctrl+O, and searches descriptions", async () => {
		let selectedPath;
		const selector = new RecapSessionSelectorComponent(
			async () => sampleSessions,
			async () => sampleSessions,
			(p) => {
				selectedPath = p;
			},
			() => {},
			() => {},
			{
				theme: plainTheme,
				keybindings: stubKeybindings,
			},
		);

		// Allow async initial scope load to resolve
		await new Promise((r) => setTimeout(r, 20));

		const defaultRender = selector.render(90).map(stripTerminalSequences).join("\n");
		assert.ok(defaultRender.includes("ctrl+o desc (off)"));
		assert.ok(defaultRender.includes("Refactor OAuth Client"));
		assert.equal(defaultRender.includes("exponential backoff"), false);

		// Press Ctrl+O -> desc (on) shows description sub-lines
		selector.handleInput("\x0f");
		const expandedRender = selector.render(90).map(stripTerminalSequences).join("\n");
		assert.ok(expandedRender.includes("ctrl+o desc (on)"));
		assert.ok(expandedRender.includes("Migrated token refresh pipeline to exponential backoff."));
		assert.ok(expandedRender.includes("Resolved wafer grid border alignment on narrow terminals."));

		// Search matches text present ONLY in description
		const matched = filterAndSortSessions(sampleSessions, "wafer grid", "relevance");
		assert.equal(matched.length, 1);
		assert.equal(matched[0]?.id, "s2");

		// Press Enter selects highlighted session
		selector.handleInput("\r");
		assert.equal(selectedPath, "/tmp/s1.jsonl");
		selector.dispose();
	});
});
