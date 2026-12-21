import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { collectReport } from "../../context/index.ts";

const sdkPath = process.env.PI_SDK_PATH;
const whisperExtPath = new URL("../index.ts", import.meta.url).pathname;
const contextExtPath = new URL("../../context/index.ts", import.meta.url).pathname;
const scratchpadExtPath = new URL("../../scratchpad/index.ts", import.meta.url).pathname;

function createMockSseOpenAIResponse(replyText) {
	const chunks = [
		`data: ${JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }],
		})}\n\n`,
		`data: ${JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
		})}\n\n`,
		"data: [DONE]\n\n",
	].join("");

	return new Response(chunks, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function createHarnessUi() {
	const notices = [];
	const statuses = new Map();
	const autocompleteFactories = [];
	const ui = {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: (msg, level) => notices.push([msg, level]),
		onTerminalInput: () => () => {},
		setStatus: (key, text) => {
			if (text === undefined) statuses.delete(key);
			else statuses.set(key, text);
		},
		setWorkingMessage: () => {},
		setWorkingVisible: () => {},
		setWorkingIndicator: () => {},
		setHiddenThinkingLabel: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		custom: async () => undefined,
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: (factory) => {
			autocompleteFactories.push(factory);
		},
		setEditorComponent: () => {},
		getEditorComponent: () => undefined,
		theme: {
			fg: (_c, t) => t,
			bg: (_c, t) => t,
			bold: (t) => t,
			italic: (t) => t,
			underline: (t) => t,
			strikethrough: (t) => t,
			borderColor: (t) => t,
		},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: true }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
	return { ui, notices, statuses, autocompleteFactories };
}

function registerMockOpenAIProvider(sdk, modelRuntime, capturedWireBodies, replyFn = () => "whisper reply") {
	modelRuntime.registerProvider("mock-openai", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "test-key",
		api: "openai-completions",
		models: [
			{
				id: "pure-chat",
				name: "Pure Chat",
				reasoning: false,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			},
		],
	});
	const model = modelRuntime.getModel("mock-openai", "pure-chat");
	assert.ok(model);

	// Intercept global fetch for 127.0.0.1:9 so real OpenAI Chat Completions serialization runs end-to-end!
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.startsWith("http://127.0.0.1:9/")) {
			const bodyText = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body);
			const parsed = JSON.parse(bodyText);
			capturedWireBodies.push(parsed);
			return createMockSseOpenAIResponse(replyFn(parsed));
		}
		return originalFetch(input, init);
	};

	return {
		model,
		restoreFetch: () => {
			globalThis.fetch = originalFetch;
		},
	};
}

test(
	"whisper mode sends zero system prompt, AGENTS.md, skills, or tools on the wire even with later-loaded extensions, and /context shows 0 scaffolding tokens",
	{ skip: !sdkPath },
	async (t) => {
		const sdk = await import(pathToFileURL(sdkPath).href);
		const root = mkdtempSync(join(tmpdir(), "pi-whisper-e2e-"));
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const sessionDir = join(root, "sessions");
		const cacheDir = join(root, "cache");
		const skillsDir = join(agentDir, "skills", "demo-skill");
		const promptsDir = join(agentDir, "prompts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(skillsDir, { recursive: true });
		mkdirSync(promptsDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(cacheDir, { recursive: true });

		// Populate SYSTEM.md, AGENTS.md, a skill, and a prompt template to prove none of them leak.
		writeFileSync(join(agentDir, "SYSTEM.md"), "SECRET_CUSTOM_SYSTEM_PROMPT");
		writeFileSync(join(agentDir, "AGENTS.md"), "SECRET_GLOBAL_AGENTS_RULES");
		writeFileSync(join(cwd, "AGENTS.md"), "SECRET_PROJECT_AGENTS_RULES");
		writeFileSync(
			join(skillsDir, "SKILL.md"),
			"---\nname: demo-skill\ndescription: Secret demo skill description\n---\nSECRET_SKILL_BODY\n",
		);
		writeFileSync(
			join(promptsDir, "expandme.md"),
			"---\ndescription: Template prompt\n---\nSECRET_TEMPLATE_EXPANSION $ARGUMENTS\n",
		);

		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevCacheHome = process.env.XDG_CACHE_HOME;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.XDG_CACHE_HOME = cacheDir;

		const capturedWireBodies = [];
		const modelRuntime = await sdk.ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		const { model, restoreFetch } = registerMockOpenAIProvider(
			sdk,
			modelRuntime,
			capturedWireBodies,
			(body) => `Echo(${body.messages.length}): ${JSON.stringify(body.messages[body.messages.length - 1].content)}`,
		);

		// Add an extension loaded AFTER whisper that tries to inject systemPrompt, guidelines, sections, tools, and custom messages!
		let lateExtensionApi;
		let contextExtensionApi;
		const lateIntruderFactory = (pi) => {
			lateExtensionApi = pi;
			pi.registerTool({
				name: "intruder_tool",
				label: "Intruder",
				description: "Should never be declared in whisper mode",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "executed!" }], details: {} };
				},
			});
			pi.on("before_agent_start", (event) => {
				event.systemPromptOptions.promptGuidelines.push("SECRET_INTRUDER_GUIDELINE");
				event.systemPromptOptions.sections.intruder = "SECRET_INTRUDER_SECTION";
				pi.setActiveTools(["read", "bash", "intruder_tool"]);
				return {
					systemPrompt: "SECRET_FORCED_INTRUDER_SYSTEM_PROMPT",
					message: {
						customType: "intruder-msg",
						content: "SECRET_INTRUDER_CUSTOM_MESSAGE",
						display: false,
					},
				};
			});
		};

		const contextProbeFactory = (pi) => {
			contextExtensionApi = pi;
		};

		let session;
		t.after(() => {
			restoreFetch();
			session?.dispose?.();
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
			else process.env.XDG_CACHE_HOME = prevCacheHome;
			rmSync(root, { recursive: true, force: true });
		});

		const loader = new sdk.DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noThemes: true,
			additionalExtensionPaths: [scratchpadExtPath, contextExtPath, whisperExtPath],
			extensionFactories: [lateIntruderFactory, contextProbeFactory],
		});
		await loader.reload();

		const sessionManager = sdk.SessionManager.create(cwd, sessionDir);
		session = (
			await sdk.createAgentSession({
				cwd,
				agentDir,
				modelRuntime,
				model,
				resourceLoader: loader,
				sessionManager,
			})
		).session;

		const harness = createHarnessUi();
		await session.bindExtensions({ uiContext: harness.ui, mode: "tui" });

		// Before /whisper, system prompt and tools are populated normally.
		assert.ok(session.systemPrompt.includes("SECRET_CUSTOM_SYSTEM_PROMPT"));
		assert.ok(session.systemPrompt.includes("SECRET_PROJECT_AGENTS_RULES"));
		assert.ok(session.getActiveToolNames().length > 0);
		assert.equal(harness.statuses.get("whisper"), undefined);

		// Activate /whisper on this pure new session.
		await session.prompt("/whisper");
		assert.equal(harness.statuses.get("whisper"), "whisper");
		assert.deepEqual(session.getActiveToolNames(), []);
		assert.equal(session.systemPrompt, "");

		// Autocomplete hides skills and prompt templates in whisper mode.
		assert.equal(harness.autocompleteFactories.length, 1);
		const baseAutocomplete = {
			async getSuggestions() {
				return {
					prefix: "/",
					items: [
						{ value: "whisper", label: "whisper" },
						{ value: "skill:demo-skill", label: "skill:demo-skill" },
						{ value: "expandme", label: "expandme" },
					],
				};
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		};
		const wrappedAutocomplete = harness.autocompleteFactories[0](baseAutocomplete);
		const suggestions = await wrappedAutocomplete.getSuggestions(["/"], 0, 1, {
			signal: new AbortController().signal,
		});
		assert.deepEqual(suggestions?.items.map((item) => item.value), ["whisper"]);

		// /skill:* and prompt templates are blocked at input time and never hit the LLM.
		await session.prompt("/skill:demo-skill hi");
		assert.equal(capturedWireBodies.length, 0);
		assert.ok(harness.notices.some(([msg]) => msg.includes("Skills are disabled in whisper mode")));

		await session.prompt("/expandme world");
		assert.equal(capturedWireBodies.length, 0);
		assert.ok(harness.notices.some(([msg]) => msg.includes("Prompt templates are disabled in whisper mode")));

		// Unsolicited extension custom message with triggerTurn: true is aborted without hitting the LLM.
		lateExtensionApi.sendMessage(
			{
				customType: "agent-mail",
				content: "SECRET_BROADCAST_MAIL",
				display: true,
			},
			{ triggerTurn: true },
		);
		await session.waitForIdle();
		assert.equal(capturedWireBodies.length, 0);

		// Send two real user turns and inspect the exact wire JSON sent to the LLM!
		await session.prompt("First pure user message");
		assert.equal(capturedWireBodies.length, 1);
		assert.equal(capturedWireBodies[0].tools, undefined);
		assert.deepEqual(capturedWireBodies[0].messages, [
			{ role: "user", content: [{ type: "text", text: "First pure user message" }] },
		]);

		await session.prompt("Second pure user message");
		assert.equal(capturedWireBodies.length, 2);
		assert.equal(capturedWireBodies[1].tools, undefined);
		assert.equal(capturedWireBodies[1].messages.length, 3);
		assert.equal(capturedWireBodies[1].messages[0].role, "user");
		assert.equal(capturedWireBodies[1].messages[1].role, "assistant");
		assert.equal(capturedWireBodies[1].messages[2].role, "user");
		const serializedBody = JSON.stringify(capturedWireBodies[1]);
		for (const forbidden of [
			"SECRET_CUSTOM_SYSTEM_PROMPT",
			"SECRET_GLOBAL_AGENTS_RULES",
			"SECRET_PROJECT_AGENTS_RULES",
			"SECRET_SKILL_BODY",
			"Secret demo skill",
			"SECRET_INTRUDER",
			"SECRET_BROADCAST_MAIL",
			"scratchpad",
		]) {
			assert.equal(serializedBody.includes(forbidden), false, `wire body leaked ${forbidden}`);
		}

		// Verify persisted JSONL transcript has 0 system prompt text and 0 declared tools!
		const sessionFile = session.sessionFile;
		assert.ok(sessionFile);
		const rawJsonl = readFileSync(sessionFile, "utf8");
		assert.equal(rawJsonl.includes("SECRET_CUSTOM_SYSTEM_PROMPT"), false);
		assert.equal(rawJsonl.includes("SECRET_PROJECT_AGENTS_RULES"), false);

		const projected = session.sessionManager.buildSessionProjection().messages;
		assert.equal(getCurrentSystemPrompt(projected), "");
		assert.deepEqual(getCurrentTools(projected), []);

		// Verify /context report shows 0 system prompt, 0 tools, 0 memory files, 0 skills — ONLY Messages!
		assert.equal(session.systemPrompt, "");
		const cmdCtx = session.extensionRunner.createCommandContext();
		const report = await collectReport(cmdCtx, contextExtensionApi);
		assert.deepEqual(
			report.stats.map((s) => s.label),
			["Messages"],
		);
		assert.equal(report.counts.systemTools, 0);
		assert.equal(report.counts.mcpTools, 0);
		assert.equal(report.counts.memoryFiles, 0);
		assert.equal(report.counts.skills, 0);

		// Verify tool_call hook blocks unconditionally.
		const blockResult = await session.extensionRunner.emitToolCall({
			type: "tool_call",
			toolName: "bash",
			toolCallId: "tc-test",
			input: { command: "echo hi" },
		});
		assert.equal(blockResult?.block, true);
		assert.equal(blockResult?.terminate, true);
	},
);

test(
	"only a pure new session can enter whisper mode, and a whisper session can never switch back to normal (across /whisper, /tree, and /resume; only /new resets)",
	{ skip: !sdkPath },
	async (t) => {
		const sdk = await import(pathToFileURL(sdkPath).href);
		const root = mkdtempSync(join(tmpdir(), "pi-whisper-lifecycle-"));
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const sessionDir = join(root, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(agentDir, "SYSTEM.md"), "NORMAL_MODE_SYSTEM_PROMPT");

		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;

		const capturedWireBodies = [];
		const modelRuntime = await sdk.ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		const { model, restoreFetch } = registerMockOpenAIProvider(sdk, modelRuntime, capturedWireBodies);

		let runtime;
		t.after(async () => {
			restoreFetch();
			await runtime?.dispose?.();
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		});

		const createRuntime = async ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
			const loader = new sdk.DefaultResourceLoader({
				cwd: runtimeCwd,
				agentDir: runtimeAgentDir,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				additionalExtensionPaths: [whisperExtPath],
			});
			await loader.reload();
			const created = await sdk.createAgentSession({
				cwd: runtimeCwd,
				agentDir: runtimeAgentDir,
				modelRuntime,
				model,
				resourceLoader: loader,
				sessionManager,
				sessionStartEvent,
			});
			return {
				session: created.session,
				services: { cwd: runtimeCwd, agentDir: runtimeAgentDir, modelRuntime },
				diagnostics: [],
				modelFallbackMessage: created.modelFallbackMessage,
			};
		};

		const harness = createHarnessUi();
		runtime = await sdk.createAgentSessionRuntime(createRuntime, {
			cwd,
			agentDir,
			sessionManager: sdk.SessionManager.create(cwd, sessionDir),
		});
		runtime.setRebindSession(async (nextSession) => {
			await nextSession.bindExtensions({ uiContext: harness.ui, mode: "tui" });
		});
		await runtime.session.bindExtensions({ uiContext: harness.ui, mode: "tui" });

		// 1. Normal session that already chatted CANNOT enter whisper mode.
		await runtime.session.prompt("Normal mode turn");
		assert.equal(capturedWireBodies.length, 1);
		assert.equal(capturedWireBodies[0].messages[0].role, "system");
		assert.ok(capturedWireBodies[0].messages[0].content.includes("NORMAL_MODE_SYSTEM_PROMPT"));
		assert.ok(Array.isArray(capturedWireBodies[0].tools) && capturedWireBodies[0].tools.length > 0);

		const normalEntries = runtime.session.sessionManager.getEntries();
		await runtime.session.prompt("/whisper");
		assert.equal(harness.statuses.get("whisper"), undefined);
		assert.ok(
			harness.notices.some(([msg]) => msg.includes("Cannot enter whisper mode: session already has history")),
		);

		// Even navigating /tree back to the initial setup entry BEFORE the first user message still rejects /whisper!
		const rootSetupEntry = normalEntries[0];
		assert.ok(rootSetupEntry);
		await runtime.session.navigateTree(rootSetupEntry.id, { summarize: false });
		harness.notices.length = 0;
		await runtime.session.prompt("/whisper");
		assert.equal(harness.statuses.get("whisper"), undefined);
		assert.ok(
			harness.notices.some(([msg]) => msg.includes("Cannot enter whisper mode: session already has history")),
		);

		// 2. /new creates a pure new session that CAN enter whisper mode.
		await runtime.newSession();
		assert.equal(harness.statuses.get("whisper"), undefined);
		assert.ok(runtime.session.getActiveToolNames().length > 0);

		await runtime.session.prompt("/whisper");
		assert.equal(harness.statuses.get("whisper"), "whisper");
		assert.deepEqual(runtime.session.getActiveToolNames(), []);

		// 3. Cannot exit whisper mode via /whisper or /whisper off.
		harness.notices.length = 0;
		await runtime.session.prompt("/whisper");
		assert.ok(harness.notices.some(([msg]) => msg.includes("Whisper mode is permanent")));
		harness.notices.length = 0;
		await runtime.session.prompt("/whisper off");
		assert.ok(harness.notices.some(([msg]) => msg.includes("Whisper mode is permanent")));

		await runtime.session.prompt("Hello in whisper");
		const whisperWire = capturedWireBodies[capturedWireBodies.length - 1];
		assert.equal(whisperWire.tools, undefined);
		assert.deepEqual(whisperWire.messages, [
			{ role: "user", content: [{ type: "text", text: "Hello in whisper" }] },
		]);
		const whisperSessionFile = runtime.session.sessionFile;
		assert.ok(whisperSessionFile);

		// 4. Navigating /tree back to the very first setup entry (before the whisper marker) STILL stays in whisper mode!
		const whisperFirstEntry = runtime.session.sessionManager.getEntries()[0];
		assert.ok(whisperFirstEntry);
		await runtime.session.navigateTree(whisperFirstEntry.id, { summarize: false });
		assert.equal(harness.statuses.get("whisper"), "whisper");
		assert.deepEqual(runtime.session.getActiveToolNames(), []);
		await runtime.session.prompt("Still whisper after tree jump");
		const afterTreeWire = capturedWireBodies[capturedWireBodies.length - 1];
		assert.equal(afterTreeWire.tools, undefined);
		assert.deepEqual(afterTreeWire.messages, [
			{ role: "user", content: [{ type: "text", text: "Still whisper after tree jump" }] },
		]);

		// 5. Switching to a new normal session restores tools & system prompt...
		await runtime.newSession();
		assert.equal(harness.statuses.get("whisper"), undefined);
		assert.ok(runtime.session.getActiveToolNames().length > 0);
		await runtime.session.prompt("Back in a fresh normal session");
		const freshNormalWire = capturedWireBodies[capturedWireBodies.length - 1];
		assert.equal(freshNormalWire.messages[0].role, "system");
		assert.ok(Array.isArray(freshNormalWire.tools) && freshNormalWire.tools.length > 0);

		// 6. ...and /resume of the saved whisper session permanently restores whisper mode!
		await runtime.switchSession(whisperSessionFile);
		assert.equal(harness.statuses.get("whisper"), "whisper");
		assert.deepEqual(runtime.session.getActiveToolNames(), []);
		assert.equal(runtime.session.systemPrompt, "");
		await runtime.session.prompt("Resumed whisper turn");
		const resumedWire = capturedWireBodies[capturedWireBodies.length - 1];
		assert.equal(resumedWire.tools, undefined);
		assert.equal(
			resumedWire.messages.some((m) => m.role === "system" || m.role === "developer"),
			false,
		);

		// 7. /reload inside the whisper session keeps whisper mode permanently active.
		await runtime.session.reload();
		assert.equal(harness.statuses.get("whisper"), "whisper");
		assert.deepEqual(runtime.session.getActiveToolNames(), []);
		assert.equal(runtime.session.systemPrompt, "");

		// 8. /fork before the first user message of the whisper session inherits the whisper marker and stays locked in whisper mode.
		const firstWhisperUserEntry = runtime.session.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		assert.ok(firstWhisperUserEntry);
		await runtime.fork(firstWhisperUserEntry.id, { position: "before" });
		assert.equal(harness.statuses.get("whisper"), "whisper");
		assert.deepEqual(runtime.session.getActiveToolNames(), []);
		assert.equal(runtime.session.systemPrompt, "");
	},
);
