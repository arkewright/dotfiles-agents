import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

// Offline integration test through the real Pi loader. Requires PI_SDK_PATH.
const sdkPath = process.env.PI_SDK_PATH;

async function loadVisibleWidth(codingAgentIndex) {
	const pkgDir = resolve(dirname(codingAgentIndex), "..");
	for (const candidate of [
		resolve(pkgDir, "../pi-tui/dist/index.js"),
		resolve(pkgDir, "../tui/dist/index.js"),
	]) {
		if (existsSync(candidate)) {
			return (await import(pathToFileURL(candidate).href)).visibleWidth;
		}
	}
	return (line) => stripVTControlCharacters(line.replace(/\x1b_[^\x07]*\x07/g, "")).length;
}

test("utility-model extension through the real pi loader", { skip: !sdkPath }, async (t) => {
	const sdk = await import(pathToFileURL(sdkPath).href);
	const visibleWidth = await loadVisibleWidth(sdkPath);
	const { UTILITY_MODEL_CHANNEL } = await import("../provider.ts");

	const base = mkdtempSync(join(tmpdir(), "pi-utility-model-integration-"));
	const cwd = join(base, "project");
	const agentDir = join(base, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	const configPath = join(agentDir, "utility-model.json");

	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const errors = [];
	let session;
	t.after(() => {
		session?.dispose?.();
		delete globalThis.__utilityModelTestProbe;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(base, { recursive: true, force: true });
	});

	// Register a sibling test extension that provides mock models and probes pi.events like a consumer.
	const testProviderExt = join(base, "test-provider.ts");
	writeFileSync(
		testProviderExt,
		`export default function (pi) {
			globalThis.__utilityModelTestProbe = (channel) => {
				let found;
				pi.events.emit(channel, (p) => { found = p; });
				return found;
			};
			pi.registerProvider("testprov", {
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: "dummy",
				api: "openai-completions",
				models: [
					{ id: "main-pro", name: "Main Pro", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 },
					{ id: "fast-mini", name: "Fast Mini", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 },
					{ id: "plain-fast", name: "Plain Fast", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 },
				],
			});
		}\n`,
	);

	const loader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [testProviderExt, new URL("../index.ts", import.meta.url).pathname],
	});
	await loader.reload();

	session = (
		await sdk.createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager: sdk.SessionManager.inMemory(),
		})
	).session;
	await session.bindExtensions({ onError: (error) => errors.push(error.error), mode: "print" });
	assert.deepEqual(errors, []);

	const runner = session.extensionRunner;
	const registry = runner.getModelRegistry();
	const mainModel = registry.find("testprov", "main-pro");
	const fastModel = registry.find("testprov", "fast-mini");
	const plainModel = registry.find("testprov", "plain-fast");
	assert.ok(mainModel && fastModel && plainModel);

	// 1. Synchronous discovery over pi.events from a sibling extension works even when unset.
	const provider = globalThis.__utilityModelTestProbe(UTILITY_MODEL_CHANNEL);
	assert.ok(provider, "utility-model answers synchronously on pi.events");
	assert.deepEqual(provider.getConfig(), {});

	const notices = [];
	const makeCmdCtx = ({ hasUI = true, selectReply, customReply } = {}) => ({
		...runner.createCommandContext(),
		model: mainModel,
		hasUI,
		ui: {
			notify: (msg, type) => notices.push({ msg, type }),
			select: async (title, opts) => (typeof selectReply === "function" ? selectReply(title, opts) : selectReply),
			custom: async (factory) => (typeof customReply === "function" ? customReply(factory) : customReply),
		},
	});

	// 2. When unset, resolve() falls back to main model.
	const fallbackCtx = makeCmdCtx();
	const fallbackResolved = provider.resolve(fallbackCtx);
	assert.equal(fallbackResolved?.source, "main");
	assert.equal(fallbackResolved?.model.id, "main-pro");
	assert.equal(fallbackResolved?.thinkingLevel, "off");

	// 3. Hand-edited JSON with model but missing thinkingLevel warns and clears back to main fallback.
	writeFileSync(configPath, JSON.stringify({ model: "testprov/fast-mini" }));
	notices.length = 0;
	const cmd = runner.getCommand("utility-model");
	assert.ok(cmd, "/utility-model command registered");
	await cmd.handler("status", makeCmdCtx());
	assert.ok(notices.some((n) => n.type === "warning" && /without "thinkingLevel"/.test(n.msg)));
	assert.deepEqual(provider.getConfig(), {});
	assert.equal(provider.resolve(fallbackCtx)?.source, "main");

	// 4. Setting via CLI command with model + thinking persists and resolves to utility model.
	notices.length = 0;
	await cmd.handler("testprov/fast-mini low", makeCmdCtx());
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
		model: "testprov/fast-mini",
		thinkingLevel: "low",
	});
	assert.deepEqual(provider.getConfig(), { model: "testprov/fast-mini", thinkingLevel: "low" });
	const resolvedUtility = provider.resolve(fallbackCtx);
	assert.equal(resolvedUtility?.source, "utility");
	assert.equal(resolvedUtility?.model.id, "fast-mini");
	assert.equal(resolvedUtility?.thinkingLevel, "low");

	// 5. Rejects unsupported thinking level for a non-reasoning model without clobbering config.
	notices.length = 0;
	await cmd.handler("testprov/plain-fast high", makeCmdCtx());
	assert.ok(notices.some((n) => n.type === "error" && /not supported/.test(n.msg)));
	assert.deepEqual(provider.getConfig(), { model: "testprov/fast-mini", thinkingLevel: "low" });

	// 6. Model without thinkingLevel prompts in TUI; cancelling leaves existing config untouched.
	notices.length = 0;
	await cmd.handler("testprov/plain-fast", makeCmdCtx({ selectReply: undefined }));
	assert.deepEqual(provider.getConfig(), { model: "testprov/fast-mini", thinkingLevel: "low" });

	// Selecting "off" in TUI prompt saves both fields.
	await cmd.handler("testprov/plain-fast", makeCmdCtx({ selectReply: (_t, opts) => opts[0] }));
	assert.deepEqual(provider.getConfig(), { model: "testprov/plain-fast", thinkingLevel: "off" });

	// 7. `/utility-model thinking` updates thinking level on reasoning model and rejects when unset.
	await cmd.handler("testprov/fast-mini minimal", makeCmdCtx());
	await cmd.handler("thinking medium", makeCmdCtx());
	assert.deepEqual(provider.getConfig(), { model: "testprov/fast-mini", thinkingLevel: "medium" });

	// 8. `/utility-model clear` resets file to {} and falls back to main model.
	await cmd.handler("clear", makeCmdCtx());
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {});
	assert.deepEqual(provider.getConfig(), {});
	assert.equal(provider.resolve(fallbackCtx)?.source, "main");

	notices.length = 0;
	await cmd.handler("thinking low", makeCmdCtx());
	assert.ok(notices.some((n) => n.type === "error" && /No utility model configured/.test(n.msg)));

	// 9. Interactive TUI picker (loaded via Pi's jiti factory) renders cleanly across widths,
	//    filters by query, requires thinking level on model pick, and supports clearing.
	const plainTheme = { fg: (_c, s) => s, bold: (s) => s };
	const kb = {
		matches: (data, id) =>
			(id === "tui.select.up" && data === "\x1b[A") ||
			(id === "tui.select.down" && data === "\x1b[B") ||
			(id === "tui.select.confirm" && data === "\r") ||
			(id === "tui.select.cancel" && data === "\x1b"),
	};

	const runPicker = (drive) => (factory) =>
		new Promise((resolve) => {
			const component = factory({}, plainTheme, kb, resolve);
			drive(component);
		});

	// Render width checks + fuzzy filter + cancelling step 2 saves nothing.
	await cmd.handler(
		"",
		makeCmdCtx({
			customReply: runPicker((picker) => {
				for (const width of [30, 80, 120]) {
					const lines = picker.render(width);
					assert.ok(lines.length > 0);
					for (const line of lines) {
						assert.ok(visibleWidth(line) <= width, `line exceeded width ${width}`);
					}
				}
				const rendered = picker.render(80).map(stripVTControlCharacters).join("\n");
				assert.match(rendered, /\(unset — fallback to main model\)/);
				assert.match(rendered, /fast-mini/);
				for (const ch of "fast-mini") picker.handleInput(ch);
				picker.handleInput("\r");
			}),
			selectReply: undefined,
		}),
	);
	assert.deepEqual(provider.getConfig(), {}, "cancelling step 2 must not save partial config");

	// Selecting fast-mini via picker + selecting "low" in step 2 saves paired config.
	await cmd.handler(
		"",
		makeCmdCtx({
			customReply: runPicker((picker) => {
				for (const ch of "fast-mini") picker.handleInput(ch);
				picker.handleInput("\r");
			}),
			selectReply: (_t, opts) => opts.find((o) => o.startsWith("low")),
		}),
	);
	assert.deepEqual(provider.getConfig(), { model: "testprov/fast-mini", thinkingLevel: "low" });

	// Selecting top item "(unset)" clears config back to {}.
	await cmd.handler(
		"",
		makeCmdCtx({
			customReply: runPicker((picker) => {
				// Current selection starts on fast-mini; filter to "unset" and confirm.
				for (const ch of "unset") picker.handleInput(ch);
				picker.handleInput("\r");
			}),
		}),
	);
	assert.deepEqual(provider.getConfig(), {});

	// 10. Regression: warning emission with a stale/disposed ctx must not throw.
	writeFileSync(configPath, JSON.stringify({ model: "testprov/fast-mini" }));
	const staleCtx = {
		get hasUI() {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		},
		modelRegistry: { getAvailable: () => [] },
	};
	assert.doesNotThrow(() => provider.resolve(staleCtx));
	writeFileSync(configPath, "{}\n");

	assert.deepEqual(errors, []);
});
