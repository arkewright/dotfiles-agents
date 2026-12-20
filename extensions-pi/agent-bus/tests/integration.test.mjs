import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { AgentBusClient, formatHomePath } from "../bus.ts";

// Offline integration test through the real Pi loader. Requires PI_SDK_PATH.
const sdkPath = process.env.PI_SDK_PATH;

async function waitFor(predicate, timeoutMs = 2500) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error("waitFor timed out");
}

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

test("agent-bus extension through the real pi loader", { skip: !sdkPath }, async (t) => {
	const sdk = await import(pathToFileURL(sdkPath).href);
	const visibleWidth = await loadVisibleWidth(sdkPath);

	// Put cwd inside HOME so we verify ~-path default naming end-to-end.
	const cacheBase = mkdtempSync(join(homedir(), ".cache", "pi-agent-bus-integration-"));
	const cwd = join(cacheBase, "workspace");
	const agentDir = join(cacheBase, "agent");
	const runtimeDir = mkdtempSync(join(tmpdir(), "pi-agent-bus-runtime-"));
	mkdirSync(cwd);
	mkdirSync(agentDir);

	const previousRuntime = process.env.XDG_RUNTIME_DIR;
	const previousBus = process.env.PI_AGENT_BUS;
	const previousName = process.env.PI_AGENT_NAME;
	process.env.XDG_RUNTIME_DIR = runtimeDir;
	delete process.env.PI_AGENT_BUS;
	delete process.env.PI_AGENT_NAME;

	const errors = [];
	const peerClients = [];
	let session;
	t.after(() => {
		for (const p of peerClients) p.close();
		session?.dispose?.();
		globalThis.__piAgentBus?.client?.close();
		if (globalThis.__piAgentBus) globalThis.__piAgentBus.client = undefined;
		delete globalThis.__agentBusTestProbe;
		delete globalThis.__agentBusRenames;
		if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = previousRuntime;
		if (previousBus === undefined) delete process.env.PI_AGENT_BUS;
		else process.env.PI_AGENT_BUS = previousBus;
		if (previousName === undefined) delete process.env.PI_AGENT_NAME;
		else process.env.PI_AGENT_NAME = previousName;
		rmSync(cacheBase, { recursive: true, force: true });
		rmSync(runtimeDir, { recursive: true, force: true });
	});

	const probeExt = join(cacheBase, "probe.ts");
	writeFileSync(
		probeExt,
		`export default function (pi) {
			globalThis.__agentBusRenames = [];
			pi.events.on("pi.agent-bus:renamed", (ev) => {
				globalThis.__agentBusRenames.push(ev);
			});
			globalThis.__agentBusTestProbe = (channel) => {
				let found;
				pi.events.emit(channel, (p) => { found = p; });
				return found;
			};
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
		additionalExtensionPaths: [probeExt, new URL("../index.ts", import.meta.url).pathname],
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

	let shutdownCalls = 0;
	let abortCalls = 0;
	const statusCalls = [];
	const notifications = [];
	await session.bindExtensions({
		onError: (error) => errors.push(error.error),
		mode: "tui",
		shutdownHandler: () => {
			shutdownCalls++;
		},
		abortHandler: () => {
			abortCalls++;
		},
		uiContext: {
			select: async () => undefined,
			confirm: async () => false,
			input: async () => undefined,
			notify: (msg, type) => notifications.push({ msg, type }),
			onTerminalInput: () => () => {},
			setStatus: (key, text) => statusCalls.push({ key, text }),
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
			addAutocompleteProvider: () => {},
			setEditorComponent: () => {},
			getEditorComponent: () => undefined,
			theme: { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s },
			getAllThemes: () => [],
			getTheme: () => undefined,
			setTheme: () => ({ success: false }),
			getToolsExpanded: () => false,
			setToolsExpanded: () => {},
		},
	});
	assert.deepEqual(errors, []);

	const runner = session.extensionRunner;
	// Intercept outgoing pi.sendMessage delivery to keep the test offline (no LLM calls).
	const deliveredMail = [];
	globalThis.__piAgentBus.deliver = (mail) => deliveredMail.push(mail);

	// 1. Only the 4 pure communication/identity/self-kill tools exist; no spawn tool; zero footer usage.
	assert.ok(session.getToolDefinition("agent_list"));
	assert.ok(session.getToolDefinition("agent_send"));
	assert.ok(session.getToolDefinition("agent_rename"));
	assert.ok(session.getToolDefinition("agent_kill"));
	assert.equal(session.getToolDefinition("agent_spawn"), undefined);
	assert.equal(session.getToolDefinition("agent_stop"), undefined);
	assert.deepEqual(statusCalls, [], "agent-bus must never touch footer status");

	// 2. Default agent name uses ~ path and cross-extension pi.events discovery works.
	const expectedName = formatHomePath(cwd);
	assert.ok(expectedName.startsWith("~/"), `expected ~ path name, got ${expectedName}`);
	const provider = globalThis.__agentBusTestProbe("pi.agent-bus:get");
	assert.equal(provider.getBus(), "default");
	assert.equal(provider.getName(), expectedName);

	// 3. before_agent_start injects own identity into promptGuidelines.
	const beforeStart = await runner.emitBeforeAgentStart({ prompt: "hi" }, { cwd, promptGuidelines: [] });
	assert.ok(
		beforeStart.systemPromptOptions.promptGuidelines.some(
			(g) => g.includes(expectedName) && g.includes("agent_kill"),
		),
	);

	// 4. Add a second live peer on the shared "default" bus and exchange messages both ways.
	const peerReceived = [];
	const peer = new AgentBusClient({
		rootDir: join(runtimeDir, "pi-agent-bus"),
		bus: "default",
		requestedName: "~/dev/peer-worker",
		cwd: join(homedir(), "dev", "peer-worker"),
		parent: expectedName,
		pid: process.pid,
		pollIntervalMs: 25,
		onMail: (m) => peerReceived.push(m),
	});
	peerClients.push(peer);

	const toolCtx = runner.createToolContext("bus-test");
	const call = (name, id, params) => session.getToolDefinition(name).execute(id, params, undefined, undefined, toolCtx);

	const listed = await call("agent_list", "l1", {});
	assert.match(listed.content[0].text, new RegExp(expectedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.match(listed.content[0].text, /~\/dev\/peer-worker \[idle, child\]/);

	const sent = await call("agent_send", "s1", { to: "~/dev/peer-worker", message: "check tests" });
	assert.match(sent.content[0].text, /Sent message to ~\/dev\/peer-worker/);
	await waitFor(() => peerReceived.length === 1);
	assert.equal(peerReceived[0].from, expectedName);
	assert.equal(peerReceived[0].message, "check tests");

	// 5. Compaction safety: mail arriving during session_before_compact is held until session_compact!
	await runner.emit({ type: "session_before_compact", preparation: {}, branchEntries: [], reason: "manual", willRetry: false, signal: new AbortController().signal });
	const r1 = peer.send(expectedName, "during-compact-1");
	const r2 = peer.send(expectedName, "during-compact-2");
	assert.deepEqual(r1.compacting, [expectedName]);
	assert.deepEqual(r2.compacting, [expectedName]);
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.equal(deliveredMail.length, 0, "mail must NOT be injected while target is compacting");

	await runner.emit({ type: "session_compact", compactionEntry: {}, fromExtension: false, reason: "manual", willRetry: false });
	await waitFor(() => deliveredMail.length === 2);
	assert.deepEqual(
		deliveredMail.map((m) => m.message),
		["during-compact-1", "during-compact-2"],
	);

	// Also verify session_compact_failed unblocks inbox delivery cleanly.
	deliveredMail.length = 0;
	await runner.emit({ type: "session_before_compact", preparation: {}, branchEntries: [], reason: "manual", willRetry: false, signal: new AbortController().signal });
	peer.send(expectedName, "after-failed-compact");
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(deliveredMail.length, 0);
	await runner.emit({ type: "session_compact_failed", reason: "manual", aborted: true, willRetry: false, fromExtension: false });
	await waitFor(() => deliveredMail.length === 1);
	assert.equal(deliveredMail[0].message, "after-failed-compact");

	// Verify session_before_tree / session_tree hold and flush.
	deliveredMail.length = 0;
	await runner.emit({ type: "session_before_tree", preparation: {}, signal: new AbortController().signal });
	peer.send(expectedName, "during-tree");
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(deliveredMail.length, 0);
	await runner.emit({ type: "session_tree", newLeafId: null, oldLeafId: null });
	await waitFor(() => deliveredMail.length === 1);
	assert.equal(deliveredMail[0].message, "during-tree");

	// 6. Verify agent-mail custom message renderer (collapse + left-click toggle + width bounds).
	const mailRenderer = runner.getMessageRenderer("agent-mail");
	assert.equal(typeof mailRenderer, "function");
	sdk.initTheme("dark");
	const longMail = "[agent-mail from ~/dev/peer-worker → ~/workspace]\n" + Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
	const mailComp = new sdk.CustomMessageComponent(
		{ role: "custom", customType: "agent-mail", content: longMail, display: true, timestamp: Date.now() },
		mailRenderer,
	);
	const collapsed = mailComp.render(60);
	for (const line of collapsed) assert.ok(visibleWidth(line) <= 60);
	assert.ok(collapsed.length <= 10);
	const clickRes = mailComp.handleMouse({
		type: "click", button: "left", x: 2, y: 2, screenX: 2, screenY: 2,
		width: 60, height: collapsed.length, shift: false, alt: false, ctrl: false,
	});
	assert.equal(clickRes.handled, true);
	assert.ok(mailComp.render(60).length > collapsed.length);

	// 7. agent_rename tool + /agents commands emit pi.agent-bus:renamed and migrate peer identity.
	const renamedTool = await call("agent_rename", "r1", { name: "worker-phase2" });
	assert.equal(renamedTool.details.name, "worker-phase2");
	assert.equal(provider.getName(), "worker-phase2");
	assert.equal(globalThis.__agentBusRenames.length, 1);
	assert.deepEqual(globalThis.__agentBusRenames[0], {
		bus: "default",
		oldName: expectedName,
		newName: "worker-phase2",
	});

	const agentsCmd = runner.getCommand("agents");
	const cmdCtx = runner.createCommandContext();
	notifications.length = 0;
	await agentsCmd.handler("name leader", cmdCtx);
	assert.equal(provider.getName(), "leader");
	assert.equal(globalThis.__agentBusRenames.length, 2);
	assert.equal(globalThis.__agentBusRenames[1].newName, "leader");
	await agentsCmd.handler("send ~/dev/peer-worker ping-from-cmd", cmdCtx);
	await waitFor(() => peerReceived.some((m) => m.message === "ping-from-cmd"));

	// 7b. An in-process secondary AgentSession (e.g. /btw) loading agent-bus must NOT hijack
	// globalThis.__piAgentBus.deliver or unregister the primary agent on dispose().
	const sideLoader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [new URL("../index.ts", import.meta.url).pathname],
	});
	await sideLoader.reload();
	const sideSession = (
		await sdk.createAgentSession({
			cwd,
			agentDir,
			resourceLoader: sideLoader,
			sessionManager: sdk.SessionManager.inMemory(cwd, { id: session.sessionManager.getSessionId() }),
		})
	).session;
	await sideSession.bindExtensions({ onError: (error) => errors.push(error.error), mode: "print" });
	sideSession.dispose();

	assert.equal(provider.getName(), "leader", "primary agent remains registered after /btw side session dispose");
	assert.ok(peer.listPeers().some((p) => p.name === "leader"), "primary peer file still live on disk");
	deliveredMail.length = 0;
	peer.send("leader", "after-side-dispose");
	await waitFor(() => deliveredMail.length === 1);
	assert.equal(deliveredMail[0].message, "after-side-dispose");

	// 7c. /agents bus emits pi.agent-bus:renamed and moves rooms cleanly.
	await agentsCmd.handler("bus room-b", cmdCtx);
	assert.equal(provider.getBus(), "room-b");
	assert.equal(globalThis.__agentBusRenames.at(-1).bus, "room-b");
	await agentsCmd.handler("bus default", cmdCtx);
	assert.equal(provider.getBus(), "default");

	// 8. agent_kill unregisters immediately, calls shutdown(), and schedules abort() in TUI mode.
	const killed = await call("agent_kill", "k1", { reason: "work done" });
	assert.match(killed.content[0].text, /Shutting down agent "leader"/);
	assert.equal(shutdownCalls, 1);
	await waitFor(() => abortCalls === 1);
	assert.deepEqual(peer.listPeers().map((p) => p.name), ["~/dev/peer-worker"], "self unregistered on agent_kill");

	assert.deepEqual(statusCalls, [], "still zero footer status mutations");
	assert.deepEqual(errors, []);
});
