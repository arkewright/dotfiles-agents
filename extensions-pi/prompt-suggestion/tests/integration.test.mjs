import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// Offline integration test through the real Pi loader with real utility-model and prompt-stash.
const sdkPath = process.env.PI_SDK_PATH;

const RIGHT_ARROW = "\x1b[C";
const CTRL_S = "\x13";

const promptSuggestionPath = new URL("../index.ts", import.meta.url).pathname;
const utilityModelPath = new URL("../../utility-model/index.ts", import.meta.url).pathname;
const promptStashPath = new URL("../../prompt-stash/index.ts", import.meta.url).pathname;

async function loadPiPackages(codingAgentIndex) {
	const sdk = await import(pathToFileURL(codingAgentIndex).href);
	const pkgDir = resolve(dirname(codingAgentIndex), "..");
	let tui;
	for (const candidate of [resolve(pkgDir, "../pi-tui/dist/index.js"), resolve(pkgDir, "../tui/dist/index.js")]) {
		if (existsSync(candidate)) {
			tui = await import(pathToFileURL(candidate).href);
			break;
		}
	}
	let ai;
	for (const candidate of [resolve(pkgDir, "../pi-ai/dist/index.js"), resolve(pkgDir, "../ai/dist/index.js")]) {
		if (existsSync(candidate)) {
			ai = await import(pathToFileURL(candidate).href);
			break;
		}
	}
	return { sdk, tui, ai };
}

function createInteractiveHarness(tuiPkg) {
	let editorFactory;
	let currentEditor;
	let renderCount = 0;
	const notices = [];

	const fakeTui = {
		terminal: { rows: 24, cols: 80 },
		requestRender: () => {
			renderCount++;
		},
	};
	const editorTheme = {
		borderColor: (s) => s,
		selectList: {
			selectedPrefix: (s) => s,
			selectedText: (s) => s,
			description: (s) => s,
			scrollInfo: (s) => s,
			noMatch: (s) => s,
		},
	};
	const keybindings = tuiPkg?.KeybindingsManager?.create
		? tuiPkg.KeybindingsManager.create()
		: { matches: () => false };

	const instantiateEditor = () => {
		const prevText = currentEditor ? (currentEditor.getExpandedText?.() ?? currentEditor.getText()) : "";
		currentEditor = editorFactory ? editorFactory(fakeTui, editorTheme, keybindings) : undefined;
		if (currentEditor) {
			currentEditor.focused = true;
			currentEditor.onSubmit = () => {};
			if (prevText) currentEditor.setText(prevText);
		}
	};

	const ui = {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: (message, type) => notices.push({ message, type }),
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
		editor: async () => undefined,
		addAutocompleteProvider: () => {},
		pasteToEditor: (text) => {
			currentEditor?.insertTextAtCursor?.(text);
			fakeTui.requestRender();
		},
		setEditorText: (text) => {
			currentEditor?.setText(text);
			fakeTui.requestRender();
		},
		getEditorText: () => currentEditor?.getExpandedText?.() ?? currentEditor?.getText() ?? "",
		setEditorComponent: (factory) => {
			editorFactory = factory;
			instantiateEditor();
		},
		getEditorComponent: () => editorFactory,
		theme: {
			fg: (color, text) => (color === "dim" ? `\x1b[2m${text}\x1b[22m` : text),
			bg: (_color, text) => text,
			bold: (text) => text,
			borderColor: (text) => text,
		},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "stub" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};

	return {
		ui,
		notices,
		get editor() {
			return currentEditor;
		},
		get renderCount() {
			return renderCount;
		},
	};
}

async function waitFor(predicate, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail("Timed out waiting for condition");
}

function writeMockProviderExtension(dir, aiIndexHref) {
	const extPath = join(dir, "mock-provider.ts");
	writeFileSync(
		extPath,
		`import { createAssistantMessageEventStream } from ${JSON.stringify(aiIndexHref)};

export default function (pi) {
	pi.registerProvider("mockprov", {
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "dummy-key",
		api: "mock-suggestion-api",
		models: [
			{
				id: "main-large",
				name: "Main Large",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
			{
				id: "util-fast",
				name: "Util Fast",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 1024,
			},
			{
				id: "util-tiny",
				name: "Util Tiny",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 340,
				maxTokens: 96,
			},
		],
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			const state = globalThis.__promptSuggestionMock;
			state.calls.push({ model, context, options });
			const respond = async () => {
				try {
					const text = await state.nextReply({ model, context, options });
					if (options?.signal?.aborted) {
						const abortedMsg = {
							role: "assistant",
							content: [],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							stopReason: "aborted",
							errorMessage: "Aborted",
							timestamp: Date.now(),
						};
						stream.push({ type: "error", reason: "aborted", error: abortedMsg });
						return;
					}
					const msg = {
						role: "assistant",
						content: [{ type: "text", text }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 14, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "stop",
						timestamp: Date.now(),
					};
					stream.push({ type: "done", reason: "stop", message: msg });
				} catch (err) {
					const errMsg = {
						role: "assistant",
						content: [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "error",
						errorMessage: err instanceof Error ? err.message : String(err),
						timestamp: Date.now(),
					};
					stream.push({ type: "error", reason: "error", error: errMsg });
				}
			};
			void respond();
			return stream;
		},
	});
}
`,
	);
	return extPath;
}

test("prompt-suggestion end-to-end with real utility-model and prompt-stash", { skip: !sdkPath }, async (t) => {
	const { sdk, tui, ai } = await loadPiPackages(sdkPath);
	assert.ok(tui && ai, "expected @earendil-works/pi-tui and @earendil-works/pi-ai next to coding-agent");

	const aiHref = pathToFileURL(
		existsSync(resolve(dirname(sdkPath), "../../pi-ai/dist/index.js"))
			? resolve(dirname(sdkPath), "../../pi-ai/dist/index.js")
			: resolve(dirname(sdkPath), "../../ai/dist/index.js"),
	).href;

	const base = mkdtempSync(join(tmpdir(), "pi-prompt-suggestion-integration-"));
	const cwd = join(base, "project");
	const agentDir = join(base, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	const utilityConfigPath = join(agentDir, "utility-model.json");

	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const mockState = {
		calls: [],
		nextReply: async () => "rw",
	};
	globalThis.__promptSuggestionMock = mockState;

	const sessions = [];
	t.after(() => {
		for (const s of sessions) s?.dispose?.();
		delete globalThis.__promptSuggestionMock;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(base, { recursive: true, force: true });
	});

	const mockProviderExt = writeMockProviderExtension(base, aiHref);
	writeFileSync(join(cwd, "AGENTS.md"), "SYSTEM_PROMPT_MARKER_RO_RW_CONTRACT\n");

	// Test load order where prompt-suggestion loads BEFORE prompt-stash (simulating arbitrary ext4 readdirSync order).
	const loader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: [mockProviderExt, utilityModelPath, promptSuggestionPath, promptStashPath],
	});
	await loader.reload();

	const sessionManager = sdk.SessionManager.inMemory(cwd);
	const { session } = await sdk.createAgentSession({
		cwd,
		agentDir,
		resourceLoader: loader,
		sessionManager,
	});
	sessions.push(session);

	const errors = [];
	const harness = createInteractiveHarness(tui);
	await session.bindExtensions({
		uiContext: harness.ui,
		mode: "tui",
		onError: (err) => errors.push(err.error),
	});
	await new Promise((r) => setTimeout(r, 0));

	assert.deepEqual(errors, []);
	assert.deepEqual(session.extensionRunner.getShortcutDiagnostics(), []);
	assert.ok(harness.editor, "custom editor installed in TUI mode");

	// Seed conversation with user text, assistant thinking + toolCall, toolResult, custom message, and assistant answer.
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Plan the prompt-suggestion extension in ro mode" }],
		timestamp: Date.now() - 4000,
	});
	sessionManager.appendMessage({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "PRIVATE_THINKING_TRACE_999" },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "README.md" } },
		],
		api: "mock-suggestion-api",
		provider: "mockprov",
		model: "main-large",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: Date.now() - 3000,
	});
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "read",
		content: [{ type: "text", text: "PRIVATE_TOOL_RESULT_888" }],
		isError: false,
		timestamp: Date.now() - 2000,
	});
	sessionManager.appendCustomMessageEntry("other-ext", "PRIVATE_CUSTOM_MSG_777", false);
	sessionManager.appendMessage({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "SECOND_THINKING_TRACE_666" },
			{ type: "text", text: "ro.\n\nHere is the implementation plan." },
		],
		api: "mock-suggestion-api",
		provider: "mockprov",
		model: "main-large",
		usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 35, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now() - 1000,
	});

	const runner = session.extensionRunner;

	// 1. Utility model is UNSET ({}) -> agent_settled does nothing.
	await runner.emit({ type: "agent_settled", aborted: false });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(mockState.calls.length, 0, "must do nothing when utility-model is unset");

	const emptyPlain = harness.editor.render(60).map(tui.stripTerminalSequences).join("\n");
	assert.doesNotMatch(emptyPlain, /\brw\b/);

	// 1b. Aborted agent_settled never calls utility-model even when configured.
	writeFileSync(
		utilityConfigPath,
		JSON.stringify({ model: "mockprov/util-fast", thinkingLevel: "low" }),
	);
	await runner.emit({ type: "agent_settled", aborted: true });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(mockState.calls.length, 0, "aborted run must not request prompt suggestion");

	// 2. Configure utility-model -> agent_settled queries utility model with pure conversation + direct system instruction.
	mockState.nextReply = async () => "rw";

	const rendersBefore = harness.renderCount;
	await runner.emit({ type: "agent_settled", aborted: false });
	await waitFor(() => harness.renderCount > rendersBefore);

	assert.equal(mockState.calls.length, 1);
	const call = mockState.calls[0];
	assert.equal(call.model.id, "util-fast");
	assert.equal(call.options.reasoning, "low");

	const sentSystem =
		call.context.systemPrompt ??
		call.context.messages.find((m) => m.role === "system")?.content;
	assert.ok(sentSystem, "systemPrompt sent to utility model");
	const sysTagIdx = sentSystem.indexOf("<system_prompt>");
	assert.ok(sysTagIdx > 0);
	assert.doesNotMatch(sentSystem.slice(0, sysTagIdx), /\byou are\b/i, "no persona framing in system demand");
	assert.match(sentSystem.slice(sysTagIdx), /SYSTEM_PROMPT_MARKER_RO_RW_CONTRACT/);

	const sentPrompt = call.context.messages.find((m) => m.role === "user")?.content;
	assert.match(sentPrompt, /Plan the prompt-suggestion extension in ro mode/);
	assert.match(sentPrompt, /Here is the implementation plan\./);
	assert.doesNotMatch(sentPrompt, /PRIVATE_THINKING_TRACE_999/);
	assert.doesNotMatch(sentPrompt, /SECOND_THINKING_TRACE_666/);
	assert.doesNotMatch(sentPrompt, /PRIVATE_TOOL_RESULT_888/);
	assert.doesNotMatch(sentPrompt, /PRIVATE_CUSTOM_MSG_777/);
	assert.doesNotMatch(sentPrompt, /README\.md/);

	// Placeholder renders inside editor within terminal width across sizes.
	for (const width of [20, 60, 100]) {
		const rendered = harness.editor.render(width);
		for (const line of rendered) {
			assert.ok(tui.visibleWidth(line) <= width, `exceeded width ${width}`);
		}
	}
	const placeholderRendered = harness.editor.render(60).join("\n");
	assert.ok(placeholderRendered.includes("\x1b[2m"), "placeholder rendered with dim ANSI styling");
	assert.match(tui.stripTerminalSequences(placeholderRendered), /rw/);
	assert.equal(harness.editor.getText(), "", "placeholder does not mutate editor text before acceptance");

	// 3. Coexistence with prompt-stash Ctrl+S even when prompt-suggestion loaded first!
	harness.ui.setEditorText("parked draft");
	assert.equal(harness.editor.getText(), "parked draft");
	harness.editor.handleInput(CTRL_S);
	assert.equal(harness.editor.getText(), "", "Ctrl+S stashed the draft");
	// With editor empty again, placeholder reappears!
	assert.match(tui.stripTerminalSequences(harness.editor.render(60).join("\n")), /rw/);

	// Pressing Right Arrow accepts the placeholder into the editor.
	harness.editor.handleInput(RIGHT_ARROW);
	assert.equal(harness.editor.getText(), "rw");

	// Pressing Ctrl+S swaps "rw" with "parked draft" via prompt-stash!
	harness.editor.handleInput(CTRL_S);
	assert.equal(harness.editor.getText(), "parked draft");
	harness.ui.setEditorText("");

	// 4. Context tail-truncation when utility-model has a tiny context window.
	writeFileSync(
		utilityConfigPath,
		JSON.stringify({ model: "mockprov/util-tiny", thinkingLevel: "off" }),
	);
	for (let i = 0; i < 6; i++) {
		sessionManager.appendMessage({
			role: "user",
			content: `EARLY_HISTORY_${i}_${"padding ".repeat(60)}`,
			timestamp: Date.now() + i * 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `EARLY_REPLY_${i}_${"detail ".repeat(60)}` }],
			api: "mock-suggestion-api",
			provider: "mockprov",
			model: "main-large",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now() + i * 2 + 1,
		});
	}
	sessionManager.appendMessage({
		role: "user",
		content: "LATEST_TAIL_QUESTION_KEEP_ME",
		timestamp: Date.now() + 100,
	});
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "LATEST_TAIL_ANSWER_KEEP_ME" }],
		api: "mock-suggestion-api",
		provider: "mockprov",
		model: "main-large",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now() + 101,
	});

	mockState.nextReply = async () => "run tests now";
	const beforeTruncRender = harness.renderCount;
	await runner.emit({ type: "agent_settled", aborted: false });
	await waitFor(() => harness.renderCount > beforeTruncRender);

	const tinyCall = mockState.calls.at(-1);
	assert.equal(tinyCall.model.id, "util-tiny");
	const tinyPrompt = tinyCall.context.messages.find((m) => m.role === "user")?.content;
	assert.doesNotMatch(tinyPrompt, /EARLY_HISTORY_0_/);
	assert.match(tinyPrompt, /LATEST_TAIL_ANSWER_KEEP_ME/);
	assert.match(tui.stripTerminalSequences(harness.editor.render(60).join("\n")), /run tests now/);

	// 5. Stale in-flight request is aborted on new user input / agent_start and never paints.
	let releaseSlow;
	let slowSignal;
	mockState.nextReply = ({ options }) => {
		slowSignal = options.signal;
		return new Promise((res) => {
			releaseSlow = () => res("stale suggestion should never show");
		});
	};
	await runner.emit({ type: "agent_settled", aborted: false });
	await waitFor(() => Boolean(releaseSlow));

	await runner.emitInput("user started next turn", undefined, "interactive");
	assert.equal(slowSignal.aborted, true, "in-flight utility-model call aborted on new user input");
	releaseSlow();
	await new Promise((r) => setTimeout(r, 30));
	assert.doesNotMatch(
		tui.stripTerminalSequences(harness.editor.render(60).join("\n")),
		/stale suggestion/,
	);

	// 6. `/utility-model clear` clears an active placeholder (both via onSubmit slash command and ui_prompt_end).
	mockState.nextReply = async () => "placeholder before clear";
	const beforeClearRender = harness.renderCount;
	await runner.emit({ type: "agent_settled", aborted: false });
	await waitFor(() => harness.renderCount > beforeClearRender);
	assert.match(tui.stripTerminalSequences(harness.editor.render(60).join("\n")), /placeholder before clear/);

	writeFileSync(utilityConfigPath, "{}\n");
	harness.editor.onSubmit("/utility-model clear");
	await waitFor(
		() => !/placeholder before clear/.test(tui.stripTerminalSequences(harness.editor.render(60).join("\n"))),
	);

	// 6a. Regression: submitting `/reload` immediately followed by `session.reload()` must NOT throw
	// `This extension ctx is stale after session replacement or reload` when the 0ms timer phase drains.
	const stalePreReloadEditor = harness.editor;
	stalePreReloadEditor.onSubmit("/reload");
	await new Promise((r) => process.nextTick(r));
	await session.reload();
	await new Promise((r) => setTimeout(r, 25));
	// Even calling onSubmit on a stale pre-reload editor reference after reload must never throw.
	assert.doesNotThrow(() => stalePreReloadEditor.onSubmit("/reload"));
	await new Promise((r) => setTimeout(r, 25));

	// 6b. Reverse load order ([prompt-stash, prompt-suggestion]) also composes Ctrl+S and Right Arrow.
	writeFileSync(
		utilityConfigPath,
		JSON.stringify({ model: "mockprov/util-fast", thinkingLevel: "low" }),
	);
	const reverseLoader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: [mockProviderExt, utilityModelPath, promptStashPath, promptSuggestionPath],
	});
	await reverseLoader.reload();
	const reverseSm = sdk.SessionManager.inMemory(cwd, undefined, sessionManager.getBranch());
	const reverseSession = (
		await sdk.createAgentSession({
			cwd,
			agentDir,
			resourceLoader: reverseLoader,
			sessionManager: reverseSm,
		})
	).session;
	sessions.push(reverseSession);
	const reverseHarness = createInteractiveHarness(tui);
	await reverseSession.bindExtensions({
		uiContext: reverseHarness.ui,
		mode: "tui",
		onError: (err) => errors.push(err.error),
	});
	mockState.nextReply = async () => "reverse-order-suggestion";
	const revBefore = reverseHarness.renderCount;
	await reverseSession.extensionRunner.emit({ type: "agent_settled", aborted: false });
	await waitFor(() => reverseHarness.renderCount > revBefore);
	reverseHarness.ui.setEditorText("draft-in-reverse");
	reverseHarness.editor.handleInput(CTRL_S);
	assert.equal(reverseHarness.editor.getText(), "");
	reverseHarness.editor.handleInput(RIGHT_ARROW);
	assert.equal(reverseHarness.editor.getText(), "reverse-order-suggestion");
	reverseHarness.editor.handleInput(CTRL_S);
	assert.equal(reverseHarness.editor.getText(), "draft-in-reverse");

	// 7. Secondary print-mode session (such as /btw) does nothing even when utility-model is configured.
	writeFileSync(
		utilityConfigPath,
		JSON.stringify({ model: "mockprov/util-fast", thinkingLevel: "low" }),
	);
	const callsBeforeSide = mockState.calls.length;
	const sideLoader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: [mockProviderExt, utilityModelPath, promptSuggestionPath],
	});
	await sideLoader.reload();
	const sideSession = (
		await sdk.createAgentSession({
			cwd,
			agentDir,
			resourceLoader: sideLoader,
			sessionManager: sdk.SessionManager.inMemory(cwd, undefined, sessionManager.getBranch()),
		})
	).session;
	sessions.push(sideSession);
	await sideSession.bindExtensions({ mode: "print", onError: (err) => errors.push(err.error) });
	await sideSession.extensionRunner.emit({ type: "agent_settled", aborted: false });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(mockState.calls.length, callsBeforeSide, "print-mode /btw session must not trigger suggestions");

	assert.deepEqual(errors, []);
});

test("prompt-suggestion does nothing when utility-model extension is not installed", { skip: !sdkPath }, async (t) => {
	const { sdk, tui } = await loadPiPackages(sdkPath);
	const base = mkdtempSync(join(tmpdir(), "pi-prompt-suggestion-noutility-"));
	const cwd = join(base, "project");
	const agentDir = join(base, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);

	let session;
	t.after(() => {
		session?.dispose?.();
		rmSync(base, { recursive: true, force: true });
	});

	const loader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [promptSuggestionPath],
	});
	await loader.reload();

	const sm = sdk.SessionManager.inMemory(cwd);
	sm.appendMessage({ role: "user", content: "hello", timestamp: Date.now() - 100 });
	sm.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "world" }],
		api: "openai-completions",
		provider: "openai",
		model: "gpt-4o",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	});

	session = (
		await sdk.createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager: sm,
		})
	).session;

	const errors = [];
	const harness = createInteractiveHarness(tui);
	await session.bindExtensions({
		uiContext: harness.ui,
		mode: "tui",
		onError: (err) => errors.push(err.error),
	});
	await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(errors, []);
});
