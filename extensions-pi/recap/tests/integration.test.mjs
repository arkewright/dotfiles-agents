import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { getLatestRecap, readRecapDescriptionFromFile, RECAP_IMPERATIVE_PROMPT } from "../recap.ts";

const sdkPath = process.env.PI_SDK_PATH;
const recapExtPath = new URL("../index.ts", import.meta.url).pathname;
const utilityExtPath = new URL("../../utility-model/index.ts", import.meta.url).pathname;
const stashExtPath = new URL("../../prompt-stash/index.ts", import.meta.url).pathname;
const suggestionExtPath = new URL("../../prompt-suggestion/index.ts", import.meta.url).pathname;

function fakeModel(provider, id, contextWindow = 128_000) {
	return {
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "http://127.0.0.1:0",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 4096,
	};
}

function createHarnessUi() {
	let editorFactory;
	let editorText = "draft prompt";
	const notices = [];
	const ui = {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: (msg, level) => notices.push([msg, level]),
		onTerminalInput: () => () => {},
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWorkingVisible: () => {},
		setWorkingIndicator: () => {},
		setHiddenThinkingLabel: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		custom: async () => undefined,
		pasteToEditor: (text) => {
			editorText += text;
		},
		setEditorText: (text) => {
			editorText = text;
		},
		getEditorText: () => editorText,
		editor: async () => undefined,
		addAutocompleteProvider: () => {},
		setEditorComponent: (factory) => {
			editorFactory = factory;
		},
		getEditorComponent: () => editorFactory,
		theme: {
			fg: (_c, t) => t,
			bg: (_c, t) => t,
			bold: (t) => t,
			borderColor: (t) => t,
		},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: true }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
	return {
		ui,
		notices,
		get editorFactory() {
			return editorFactory;
		},
		get editorText() {
			return editorText;
		},
	};
}

function installFakeUtilityStream(session, handler) {
	const fast = fakeModel("fastprov", "fast-mini", 32_768);
	const registry = session.extensionRunner.getModelRegistry();
	registry.getAvailable = () => [fast];
	registry.streamSimple = (model, context, streamOptions) => ({
		async result() {
			const replyText = await handler({ model, context, streamOptions });
			return {
				role: "assistant",
				content: [{ type: "text", text: replyText }],
				stopReason: "stop",
				usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0 } },
			};
		},
	});
}

async function waitFor(predicate, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("Timed out waiting for condition");
}

test("when utility-model is unset, auto-trigger and /recap do nothing", { skip: !sdkPath }, async (t) => {
	const sdk = await import(pathToFileURL(sdkPath).href);
	const root = mkdtempSync(join(tmpdir(), "pi-recap-unset-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let session;
	t.after(() => {
		session?.dispose?.();
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	const loader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [utilityExtPath, recapExtPath],
	});
	await loader.reload();

	const sessionManager = sdk.SessionManager.create(cwd, sessionDir);
	session = (await sdk.createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager })).session;

	let utilityCalls = 0;
	installFakeUtilityStream(session, async () => {
		utilityCalls++;
		return "<name>Should Not Run</name><description>Should not run.</description>";
	});

	const harness = createHarnessUi();
	const errors = [];
	await session.bindExtensions({
		uiContext: harness.ui,
		mode: "print",
		onError: (err) => errors.push(err.error),
	});

	// Simulate first user instruction persisted + message_end / turn_start
	const userMsg = { role: "user", content: [{ type: "text", text: "Hello world" }], timestamp: Date.now() };
	await session.extensionRunner.emitMessageEnd({ type: "message_end", message: userMsg });
	sessionManager.appendMessage(userMsg);
	await session.extensionRunner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
	await new Promise((r) => setTimeout(r, 50));

	assert.equal(utilityCalls, 0);
	assert.equal(sessionManager.getSessionName(), undefined);
	assert.equal(getLatestRecap(sessionManager.getEntries()), undefined);

	// Manual /recap also does nothing when utility-model is unset
	await session.prompt("/recap");
	assert.equal(utilityCalls, 0);
	assert.equal(sessionManager.getSessionName(), undefined);
	assert.deepEqual(errors, []);
});

test(
	"auto-triggers on first instruction, /recap re-summarizes pure conversation with system prompt, and composes with prompt-stash",
	{ skip: !sdkPath },
	async (t) => {
		const sdk = await import(pathToFileURL(sdkPath).href);
		const root = mkdtempSync(join(tmpdir(), "pi-recap-configured-"));
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const sessionDir = join(root, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(
			join(agentDir, "utility-model.json"),
			`${JSON.stringify({ model: "fastprov/fast-mini", thinkingLevel: "low" })}\n`,
		);

		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		let session;
		let sideSession;
		t.after(() => {
			sideSession?.dispose?.();
			session?.dispose?.();
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		});

		const loader = new sdk.DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			// Load prompt-stash AFTER recap to verify resources_discover re-wrapping preserves both!
			additionalExtensionPaths: [utilityExtPath, recapExtPath, stashExtPath],
		});
		await loader.reload();

		const sessionManager = sdk.SessionManager.create(cwd, sessionDir);
		session = (await sdk.createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager })).session;

		const utilityRequests = [];
		installFakeUtilityStream(session, async ({ context }) => {
			utilityRequests.push({
				systemPrompt: context.systemPrompt,
				userPrompt: context.messages[0]?.content,
			});
			if (utilityRequests.length === 1) {
				return "<name>Initial Recap Title</name><description>Started developing the recap extension.</description>";
			}
			return "<name>Completed Recap Extension</name><description>Finished editor border badge and resume description toggle.</description>";
		});

		const harness = createHarnessUi();
		const errors = [];
		await session.bindExtensions({
			uiContext: harness.ui,
			mode: "print",
			onError: (err) => errors.push(err.error),
		});
		assert.deepEqual(errors, []);
		assert.deepEqual(session.extensionRunner.getCommandDiagnostics(), []);
		assert.deepEqual(session.extensionRunner.getShortcutDiagnostics(), []);

		// Editor composes prompt-stash (Ctrl+S) AND recap right-top-border
		const editor = harness.editorFactory(
			{ terminal: { rows: 30, cols: 80 }, requestRender: () => {} },
			{ borderColor: (s) => s },
			{},
		);
		editor.handleInput("\x13");
		assert.equal(harness.editorText, "", "prompt-stash Ctrl+S still works inside wrapped editor");
		editor.handleInput("\x13");
		assert.equal(harness.editorText, "draft prompt", "prompt-stash restores draft");

		// 1. First user instruction triggers recap automatically
		const u1 = {
			role: "user",
			content: [{ type: "text", text: "Develop a pi extension named recap" }],
			timestamp: Date.now(),
		};
		await session.extensionRunner.emitMessageEnd({ type: "message_end", message: u1 });
		sessionManager.appendMessage(u1);
		await waitFor(() => sessionManager.getSessionName() === "Initial Recap Title");

		assert.equal(utilityRequests.length, 1);
		assert.ok(utilityRequests[0].systemPrompt.startsWith(RECAP_IMPERATIVE_PROMPT));
		assert.ok(utilityRequests[0].systemPrompt.includes("<current_system_prompt>"));
		assert.match(utilityRequests[0].userPrompt, /Develop a pi extension named recap/);

		const sessionFile = sessionManager.getSessionFile();
		assert.ok(sessionFile);
		assert.equal(await readRecapDescriptionFromFile(sessionFile), "Started developing the recap extension.");
		assert.ok(stripTerminalSequences(editor.renderTopBorder(60, 0)).endsWith(" Initial Recap Title ──"));

		// 2. Append assistant tool call, tool result, thinking, assistant reply, and a 2nd user message.
		// Auto-trigger must NOT fire again now that session has a recap entry.
		sessionManager.appendMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "SECRET_THINKING_BLOCK" },
				{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "SECRET_TOOL_CMD" } },
			],
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "bash",
			content: [{ type: "text", text: "SECRET_TOOL_RESULT_OUTPUT" }],
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Implemented right top border and /resume toggle." }],
			timestamp: Date.now(),
		});
		const u2 = {
			role: "user",
			content: [{ type: "text", text: "Add unit and integration tests." }],
			timestamp: Date.now(),
		};
		await session.extensionRunner.emitMessageEnd({ type: "message_end", message: u2 });
		sessionManager.appendMessage(u2);
		await session.extensionRunner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(utilityRequests.length, 1, "subsequent user messages do not re-trigger auto-recap");

		// 3. Secondary in-process /btw session stays inert while primary session is alive
		const sideLoader = new sdk.DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: [utilityExtPath, recapExtPath],
		});
		await sideLoader.reload();
		sideSession = (
			await sdk.createAgentSession({
				cwd,
				agentDir,
				resourceLoader: sideLoader,
				sessionManager: sdk.SessionManager.inMemory(cwd),
			})
		).session;
		installFakeUtilityStream(sideSession, async () => {
			utilityRequests.push({ side: true });
			return "<name>Side Leak</name><description>Leak</description>";
		});
		await sideSession.bindExtensions({ mode: "print" });
		const sideMsg = { role: "user", content: [{ type: "text", text: "Side question" }], timestamp: Date.now() };
		await sideSession.extensionRunner.emitMessageEnd({ type: "message_end", message: sideMsg });
		sideSession.sessionManager.appendMessage(sideMsg);
		await sideSession.prompt("/recap");
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(utilityRequests.length, 1, "secondary /btw session never triggers recap");
		await sideSession.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });

		// 4. Manual /recap updates name & description using pure conversation only
		await session.prompt("/recap");
		assert.equal(utilityRequests.length, 2);
		const secondPrompt = utilityRequests[1].userPrompt;
		assert.ok(secondPrompt.includes("Develop a pi extension named recap"));
		assert.ok(secondPrompt.includes("Implemented right top border and /resume toggle."));
		assert.ok(secondPrompt.includes("Add unit and integration tests."));
		assert.equal(secondPrompt.includes("SECRET_THINKING_BLOCK"), false);
		assert.equal(secondPrompt.includes("SECRET_TOOL_CMD"), false);
		assert.equal(secondPrompt.includes("SECRET_TOOL_RESULT_OUTPUT"), false);

		assert.equal(sessionManager.getSessionName(), "Completed Recap Extension");
		assert.equal(
			await readRecapDescriptionFromFile(sessionFile),
			"Finished editor border badge and resume description toggle.",
		);
		assert.ok(stripTerminalSequences(editor.renderTopBorder(60, 0)).endsWith(" Completed Recap Extension ──"));

		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		assert.deepEqual(errors, []);
	},
);

test("resumed unrecapped session auto-triggers on the next user instruction", { skip: !sdkPath }, async (t) => {
	const sdk = await import(pathToFileURL(sdkPath).href);
	const root = mkdtempSync(join(tmpdir(), "pi-recap-resumed-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(agentDir, "utility-model.json"),
		`${JSON.stringify({ model: "fastprov/fast-mini", thinkingLevel: "off" })}\n`,
	);

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let session;
	t.after(() => {
		session?.dispose?.();
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	// Pre-populate an older session file that has history but no recap entry
	const priorManager = sdk.SessionManager.create(cwd, sessionDir);
	priorManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Legacy question about sqlite indexing" }],
		timestamp: Date.now() - 10_000,
	});
	priorManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Added composite index on (user_id, created_at)." }],
		timestamp: Date.now() - 9000,
	});
	const existingFile = priorManager.getSessionFile();
	assert.ok(existingFile);

	// Open the resumed session
	const resumedManager = sdk.SessionManager.open(existingFile, sessionDir);
	const loader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [utilityExtPath, recapExtPath],
	});
	await loader.reload();
	session = (await sdk.createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager: resumedManager }))
		.session;

	const prompts = [];
	installFakeUtilityStream(session, async ({ context }) => {
		prompts.push(context.messages[0]?.content);
		return "<name>SQLite Composite Index</name><description>Indexed user_id and created_at and verified query plan.</description>";
	});

	await session.bindExtensions({ mode: "print" });
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(prompts.length, 0, "merely opening an old session does not trigger recap before user instruction");

	// Next user instruction auto-triggers recap across old + new history
	const nextUser = {
		role: "user",
		content: [{ type: "text", text: "Verify EXPLAIN QUERY PLAN output" }],
		timestamp: Date.now(),
	};
	await session.extensionRunner.emitMessageEnd({ type: "message_end", message: nextUser });
	resumedManager.appendMessage(nextUser);

	await waitFor(() => resumedManager.getSessionName() === "SQLite Composite Index");
	assert.equal(prompts.length, 1);
	assert.ok(prompts[0].includes("Legacy question about sqlite indexing"));
	assert.ok(prompts[0].includes("Added composite index on (user_id, created_at)."));
	assert.ok(prompts[0].includes("Verify EXPLAIN QUERY PLAN output"));

	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
});

test(
	"end-to-end /resume interception opens recap selector with disk descriptions, Ctrl+O toggle, live rename, and switchSession",
	{ skip: !sdkPath },
	async (t) => {
		const sdk = await import(pathToFileURL(sdkPath).href);
		const root = mkdtempSync(join(tmpdir(), "pi-recap-resume-e2e-"));
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const sessionDir = join(root, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });

		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		let session;
		t.after(() => {
			session?.dispose?.();
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		});

		// Create another saved session on disk with a recap name + description
		const otherSession = sdk.SessionManager.create(cwd, sessionDir);
		otherSession.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Optimize matrix multiplication kernel" }],
			timestamp: Date.now() - 60_000,
		});
		otherSession.appendSessionInfo("SIMD GEMM Kernel");
		otherSession.appendCustomEntry("recap", {
			name: "SIMD GEMM Kernel",
			description: "Tiled AVX2 micro-kernel with 4x8 register blocking.",
			updatedAt: new Date().toISOString(),
		});
		const otherFile = otherSession.getSessionFile();
		assert.ok(otherFile);

		// Create active session
		const currentManager = sdk.SessionManager.create(cwd, sessionDir);
		currentManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Current active work" }],
			timestamp: Date.now(),
		});
		currentManager.appendSessionInfo("Active Session");
		currentManager.appendCustomEntry("recap", {
			name: "Active Session",
			description: "Working on current feature.",
			updatedAt: new Date().toISOString(),
		});

		const loader = new sdk.DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: [utilityExtPath, recapExtPath],
		});
		await loader.reload();
		session = (
			await sdk.createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager: currentManager })
		).session;

		const harness = createHarnessUi();
		let customResolve;
		let mountedSelector;
		harness.ui.custom = (factory) =>
			new Promise((resolve) => {
				customResolve = resolve;
				mountedSelector = factory(
					{ requestRender: () => {}, terminal: { rows: 30, cols: 100 } },
					harness.ui.theme,
					{
						matches: (data, binding) => binding === "app.tools.expand" && data === "\x0f",
						getKeys: () => [],
					},
					(result) => resolve(result),
				);
			});

		const switchedPaths = [];
		const errors = [];
		await session.bindExtensions({
			uiContext: harness.ui,
			mode: "tui",
			commandContextActions: {
				waitForIdle: async () => {},
				newSession: async () => ({ cancelled: false }),
				fork: async () => ({ cancelled: false }),
				navigateTree: async () => ({ cancelled: false }),
				switchSession: async (targetPath) => {
					switchedPaths.push(targetPath);
					return { cancelled: false };
				},
				reload: async () => {},
			},
			onError: (err) => errors.push(err.error),
		});

		const editor = harness.editorFactory(
			{ terminal: { rows: 30, cols: 100 }, requestRender: () => {} },
			{ borderColor: (s) => s },
			{},
		);
		let fellThroughToBuiltInResume = false;
		editor.onSubmit = () => {
			fellThroughToBuiltInResume = true;
		};

		// Submit /resume through the wrapped editor
		editor.onSubmit("/resume");
		assert.equal(fellThroughToBuiltInResume, false, "/resume is intercepted before built-in selector");

		await waitFor(() => Boolean(mountedSelector));
		await waitFor(() =>
			mountedSelector
				.render(100)
				.map(stripTerminalSequences)
				.join("\n")
				.includes("SIMD GEMM Kernel"),
		);

		// Default desc (off): description hidden
		const initialText = mountedSelector.render(100).map(stripTerminalSequences).join("\n");
		assert.ok(initialText.includes("desc (off)"));
		assert.equal(initialText.includes("Tiled AVX2 micro-kernel"), false);

		// Toggle Ctrl+O -> desc (on): description from disk + live session both shown!
		mountedSelector.handleInput("\x0f");
		const toggledText = mountedSelector.render(100).map(stripTerminalSequences).join("\n");
		assert.ok(toggledText.includes("desc (on)"));
		assert.ok(toggledText.includes("Tiled AVX2 micro-kernel with 4x8 register blocking."));
		assert.ok(toggledText.includes("Working on current feature."));

		// Navigate down to SIMD GEMM Kernel and press Enter to resume
		mountedSelector.handleInput("\x1b[B"); // Down arrow
		mountedSelector.handleInput("\r"); // Enter
		assert.ok(customResolve);
		await waitFor(() => switchedPaths.length === 1);
		assert.equal(switchedPaths[0], otherFile);

		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		assert.deepEqual(errors, []);
	},
);

test(
	"composes cleanly with prompt-stash and prompt-suggestion without factory re-wrap loops or onSubmit clobbering",
	{ skip: !sdkPath },
	async (t) => {
		const sdk = await import(pathToFileURL(sdkPath).href);
		const root = mkdtempSync(join(tmpdir(), "pi-recap-3way-editor-"));
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const sessionDir = join(root, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(
			join(agentDir, "utility-model.json"),
			`${JSON.stringify({ model: "fastprov/fast-mini", thinkingLevel: "low" })}\n`,
		);

		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		let session;
		t.after(() => {
			session?.dispose?.();
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		});

		const loader = new sdk.DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: [utilityExtPath, recapExtPath, stashExtPath, suggestionExtPath],
		});
		await loader.reload();

		const manager = sdk.SessionManager.create(cwd, sessionDir);
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Implement parser" }],
			timestamp: Date.now() - 2000,
		});
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Parser implemented." }],
			timestamp: Date.now() - 1000,
		});
		manager.appendSessionInfo("Parser Implementation");
		manager.appendCustomEntry("recap", {
			name: "Parser Implementation",
			description: "Implemented parser module.",
			updatedAt: new Date().toISOString(),
		});

		session = (await sdk.createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager: manager }))
			.session;

		installFakeUtilityStream(session, async () => "Run the parser test suite");

		const harness = createHarnessUi();
		let setEditorCalls = 0;
		const origSetEditor = harness.ui.setEditorComponent;
		harness.ui.setEditorComponent = (f) => {
			setEditorCalls++;
			origSetEditor(f);
		};
		let resumeModalOpened = 0;
		harness.ui.custom = async () => {
			resumeModalOpened++;
			return undefined;
		};

		const errors = [];
		await session.bindExtensions({
			uiContext: harness.ui,
			mode: "tui",
			onError: (err) => errors.push(err.error),
		});

		// Trigger agent_settled so prompt-suggestion generates a placeholder and runs ensureEditorInstalled
		await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
		await waitFor(() => {
			const ed = harness.editorFactory(
				{ terminal: { rows: 30, cols: 80 }, requestRender: () => {} },
				{ borderColor: (s) => s, selectList: {} },
				{ matches: () => false, getKeys: () => [] },
			);
			return ed.render(70).map(stripTerminalSequences).join("\n").includes("Run the parser test suite");
		});

		const callsAfterFirstSettle = setEditorCalls;
		await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(setEditorCalls, callsAfterFirstSettle, "no factory re-wrap ping-pong across agent_settled");

		const editor = harness.editorFactory(
			{ terminal: { rows: 30, cols: 80 }, requestRender: () => {} },
			{ borderColor: (s) => s, selectList: {} },
			{ matches: () => false, getKeys: () => [] },
		);
		const forwarded = [];
		editor.onSubmit = (text) => forwarded.push(text);
		await new Promise((r) => setTimeout(r, 5));

		// Both recap top-right border AND prompt-suggestion placeholder appear simultaneously
		const rendered = editor.render(70).map(stripTerminalSequences);
		assert.ok(rendered[0].endsWith(" Parser Implementation ──"), "recap top-right border preserved");
		assert.ok(rendered.slice(1).join("\n").includes("Run the parser test suite"), "placeholder preserved");

		// /resume intercepted by recap; normal submit forwarded through prompt-suggestion + downstream
		editor.onSubmit("/resume");
		await waitFor(() => resumeModalOpened === 1);
		assert.deepEqual(forwarded, []);

		editor.onSubmit("regular message");
		assert.deepEqual(forwarded, ["regular message"]);

		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		assert.deepEqual(errors, []);
	},
);

test(
	"aborted turn, manual /name, and direct session.dispose() safely cancel in-flight recap and never crash render",
	{ skip: !sdkPath },
	async (t) => {
		const sdk = await import(pathToFileURL(sdkPath).href);
		const root = mkdtempSync(join(tmpdir(), "pi-recap-abort-lifecycle-"));
		const cwd = join(root, "workspace");
		const agentDir = join(root, "agent");
		const sessionDir = join(root, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(
			join(agentDir, "utility-model.json"),
			`${JSON.stringify({ model: "fastprov/fast-mini", thinkingLevel: "low" })}\n`,
		);

		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		let session;
		t.after(() => {
			session?.dispose?.();
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		});

		const loader = new sdk.DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: [utilityExtPath, recapExtPath],
		});
		await loader.reload();

		const manager = sdk.SessionManager.create(cwd, sessionDir);
		session = (await sdk.createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager: manager }))
			.session;

		const signals = [];
		let releaseRecap;
		installFakeUtilityStream(session, async ({ streamOptions }) => {
			signals.push(streamOptions?.signal);
			await new Promise((resolve) => {
				releaseRecap = resolve;
				streamOptions?.signal?.addEventListener("abort", resolve, { once: true });
			});
			return "<name>Stale Auto Title</name>\n<description>Should never apply.</description>";
		});

		const harness = createHarnessUi();
		const errors = [];
		await session.bindExtensions({
			uiContext: harness.ui,
			mode: "tui",
			onError: (err) => errors.push(err.error),
		});

		const editor = harness.editorFactory(
			{ terminal: { rows: 24, cols: 80 }, requestRender: () => {} },
			{ borderColor: (s) => s, selectList: {} },
			{ matches: () => false, getKeys: () => [] },
		);

		// Start auto-recap on first user prompt, then abort the turn (Escape / /q pre-shutdown).
		manager.appendMessage({ role: "user", content: [{ type: "text", text: "Accidental prompt" }], timestamp: Date.now() });
		await session.extensionRunner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
		await waitFor(() => signals.length === 1);
		await session.extensionRunner.emit({ type: "agent_settled", aborted: true });
		assert.equal(signals[0].aborted, true, "aborted turn cancels in-flight auto-recap");
		releaseRecap?.();
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(manager.getSessionName(), undefined, "cancelled recap must not write stale title");

		// Explicit /name while a manual /recap is in flight cancels the recap rather than getting overwritten.
		const recapCmd = session.extensionRunner.getCommand("recap");
		void recapCmd.handler("", session.extensionRunner.createCommandContext());
		await waitFor(() => signals.length === 2);
		session.setSessionName("User Custom Title");
		await waitFor(() => signals[1].aborted === true);
		releaseRecap?.();
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(manager.getSessionName(), "User Custom Title");

		// Direct session.dispose() invalidates pi & ctx without emitting session_shutdown: editor.render() must never throw.
		session.dispose();
		session = undefined;
		assert.doesNotThrow(() => editor.render(70));
		assert.deepEqual(errors, []);
	},
);
