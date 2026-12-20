import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

// Offline tool-layer test: loads the real pi runtime and the extension, then calls the tools.
// No model request is made. Requires PI_SDK_PATH (the release's dist/index.js).
const sdkPath = process.env.PI_SDK_PATH;
// Keep the liveness heartbeat short so the one-shot hold surfaces it within the test.
process.env.PI_JOBS_HEARTBEAT_SECONDS = "1";

async function waitFor(predicate, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error("waitFor timed out");
}

function tmuxOut(args, socket) {
	return execFileSync("tmux", ["-L", socket, ...args], {
		encoding: "utf8",
		env: { ...process.env, TMUX: "", TMUX_PANE: "" },
	}).trim();
}

test("jobs tools through the real pi loader", { skip: !sdkPath }, async (t) => {
	const sdk = await import(pathToFileURL(sdkPath).href);
	const { getJob, registry } = await import("../jobs.ts");
	const base = mkdtempSync(join(homedir(), ".cache", "pi-jobs-integration-"));
	const cwd = join(base, "project");
	const agentDir = join(base, "agent");
	const tmuxSocket = `pi-jobs-int-${randomBytes(4).toString("hex")}`;
	mkdirSync(cwd);
	mkdirSync(agentDir);
	const previousRuntimeDir = process.env.XDG_RUNTIME_DIR;
	const previousCacheHome = process.env.XDG_CACHE_HOME;
	const previousTmuxSocket = process.env.PI_JOBS_TMUX_SOCKET;
	const previousTmux = process.env.TMUX;
	const previousPane = process.env.TMUX_PANE;
	process.env.XDG_RUNTIME_DIR = base;
	process.env.XDG_CACHE_HOME = join(base, "cache");
	process.env.PI_JOBS_TMUX_SOCKET = tmuxSocket;
	delete process.env.TMUX;
	delete process.env.TMUX_PANE;

	// Stub utility-model sibling extension controlled by globalThis.__utilityStub.
	const utilityStubPath = join(base, "utility-stub.ts");
	writeFileSync(
		utilityStubPath,
		`export default function (pi) {
			pi.events.on("pi.utility-model:get", (reply) => {
				const stub = globalThis.__utilityStub;
				if (stub && typeof reply === "function") reply(stub);
			});
		}\n`,
	);

	const errors = [];
	let session;
	t.after(() => {
		session?.dispose?.();
		registry.onExit();
		delete globalThis.__utilityStub;
		try {
			execFileSync("tmux", ["-L", tmuxSocket, "kill-server"], { stdio: "ignore" });
		} catch {}
		if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = previousRuntimeDir;
		if (previousCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = previousCacheHome;
		if (previousTmuxSocket === undefined) delete process.env.PI_JOBS_TMUX_SOCKET;
		else process.env.PI_JOBS_TMUX_SOCKET = previousTmuxSocket;
		if (previousTmux === undefined) delete process.env.TMUX;
		else process.env.TMUX = previousTmux;
		if (previousPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = previousPane;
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
		additionalExtensionPaths: [utilityStubPath, new URL("../index.ts", import.meta.url).pathname],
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
	const notified = [];
	registry.notify = (text) => notified.push(text);

	// Four in-process tools are declared; the rest is the filesystem.
	assert.ok(session.getToolDefinition("job_start"));
	assert.ok(session.getToolDefinition("job_watch"));
	assert.ok(session.getToolDefinition("job_stop"));
	assert.ok(session.getToolDefinition("job_rename"));
	assert.equal(session.getToolDefinition("job_start").parameters.properties.sandbox, undefined);
	for (const removed of ["job_logs", "job_wait", "job_kill", "job_signal", "job_stdin"]) {
		assert.equal(session.getToolDefinition(removed), undefined, `${removed} is no longer a tool`);
	}

	const runner = session.extensionRunner;
	const messageRenderer = runner.getMessageRenderer("job");
	assert.equal(typeof messageRenderer, "function");
	const notificationText = '[job render "preview"] exit 0\n' + Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
	sdk.initTheme("dark");
	const notification = new sdk.CustomMessageComponent(
		{ role: "custom", customType: "job", content: notificationText, display: true, timestamp: Date.now() },
		messageRenderer,
	);
	const collapsedLines = notification.render(80);
	assert.ok(collapsedLines.length <= 10, "custom notifications start collapsed like tool output");
	const click = () => notification.handleMouse({
		type: "click", button: "left", x: 2, y: 2, screenX: 2, screenY: 2,
		width: 80, height: notification.render(80).length, shift: false, alt: false, ctrl: false,
	});
	const clicked = click();
	assert.equal(clicked.handled, true, "the host routes the click to the notification renderer");
	assert.equal(clicked.render, true, "the mouse event requests a redraw");
	assert.ok(notification.render(80).length > collapsedLines.length);
	notification.invalidate();
	assert.ok(notification.render(80).length > collapsedLines.length, "local expansion survives a host rebuild");
	notification.setOutputPad(2);
	assert.ok(notification.render(80).length > collapsedLines.length, "padding changes preserve local expansion");
	notification.setOutputPad(1);
	click();
	assert.deepEqual(notification.render(80), collapsedLines, "a second click collapses the notification");
	notification.setExpanded(true);
	assert.ok(notification.render(80).length > collapsedLines.length, "the regular expansion toggle reveals the logs");
	notification.setExpanded(false);
	assert.deepEqual(notification.render(80), collapsedLines);

	// Tool renderers use Pi's own result region and click expansion, with no terminal I/O.
	for (const [name, args, details] of [
		["job_start", { command: "build", name: "build" }, { id: "render", pid: 12345, dir: "/private/logs" }],
		["job_watch", { id: "render", pattern: "error" }, { id: "render" }],
		["job_stop", { id: "render" }, { id: "render", summary: "stopped: killed by SIGTERM" }],
		["job_rename", { id: "render", name: "build-2" }, { id: "render", summary: '"build" → "build-2"' }],
	]) {
		const view = new sdk.ToolExecutionComponent(name, `render-${name}`, args, {}, session.getToolDefinition(name), { requestRender() {} }, cwd);
		const fullText = "full result details\nprivate log path and status";
		view.updateResult({ content: [{ type: "text", text: fullText }], details });
		const lines = () => view.render(80).map(stripVTControlCharacters).join("\n");
		assert.doesNotMatch(lines(), /private log path/);
		const clickResult = () => {
			const rendered = view.render(80).map(stripVTControlCharacters);
			return view.handleMouse({ type: "click", button: "left", x: 2, y: rendered.findIndex((line) => line.includes("→")),
				screenX: 2, screenY: 2, width: 80, height: rendered.length, shift: false, alt: false, ctrl: false });
		};
		assert.equal(clickResult().handled, true);
		assert.match(lines(), /private log path/);
		assert.equal(clickResult().handled, true);
		assert.doesNotMatch(lines(), /private log path/);
	}

	const ctx = runner.createToolContext("jobs-test");
	const call = (name, toolCallId, params) =>
		session.getToolDefinition(name).execute(toolCallId, params, undefined, undefined, ctx);

	const started = await call("job_start", "s1", {
		command: "printf 'one\\n'; printf 'oops\\n' >&2; sleep 0.05; printf 'two\\n'",
		name: "quick",
	});
	assert.equal(started.isError, undefined);
	assert.match(started.content[0].text, /You will be notified when it exits/);
	const { id, dir, pid, tmuxSession, tmuxWindowId } = started.details;
	assert.equal(typeof tmuxSession, "string");
	assert.equal(typeof tmuxWindowId, "string");
	assert.equal(tmuxOut(["display-message", "-p", "-t", tmuxWindowId, "#{window_name}"], tmuxSocket), "quick");

	const plainTheme = { fg: (_color, text) => text, bold: (text) => text };
	for (const [toolName, expected] of [
		["job_watch", `job watch ${id} "quick" · 600s`],
		["job_stop", `job stop ${id} "quick" · SIGTERM`],
	]) {
		const row = session.getToolDefinition(toolName).renderCall({ id }, plainTheme, { state: {} });
		assert.equal(row.render(120).map(stripVTControlCharacters).map((line) => line.trimEnd()).join("\n"), expected);
	}
	assert.equal(typeof id, "string");
	assert.equal(dir, join(base, "pi-jobs", id));
	assert.equal(statSync(dir).mode & 0o777, 0o700);

	// Companion files are the API.
	const pgidPath = join(dir, "pgid");
	const commandPath = join(dir, "command");
	assert.equal(existsSync(pgidPath), true);
	assert.equal(readFileSync(pgidPath, "utf8").trim(), String(pid));
	assert.match(readFileSync(commandPath, "utf8"), /printf/);

	await waitFor(() => existsSync(join(dir, "status")));
	assert.match(readFileSync(join(dir, "stdout"), "utf8"), /one[\s\S]*two/);
	assert.match(readFileSync(join(dir, "stderr"), "utf8"), /oops/);
	assert.match(readFileSync(join(dir, "status"), "utf8"), /exit 0/);

	// job_rename updates job.name cleanly even after the tmux window has closed on exit.
	const renamed = await call("job_rename", "r1", { id, name: "quick-v2" });
	assert.equal(renamed.details.name, "quick-v2");
	assert.equal(getJob(id).name, "quick-v2");

	// Naming with utility-model:
	// Case A: utility-model installed but UNSET (empty) -> keeps random 8-char hex string, never calls completeText.
	let completeCalls = [];
	globalThis.__utilityStub = {
		getConfig: () => ({}),
		resolve: (_ctx, opts) => (opts?.fallbackToMain === false ? undefined : { model: {}, thinkingLevel: "off", source: "main" }),
		completeText: async (_ctx, opts) => {
			completeCalls.push(opts);
			return { text: "should-not-run" };
		},
	};
	const unsetNamed = await call("job_start", "u1", { command: "sleep 0.1" });
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(completeCalls.length, 0, "unset utility-model must not be called for job naming");
	assert.match(getJob(unsetNamed.details.id).name, /^[0-9a-f]{8}$/);
	assert.equal(
		tmuxOut(["display-message", "-p", "-t", unsetNamed.details.tmuxWindowId, "#{window_name}"], tmuxSocket),
		getJob(unsetNamed.details.id).name,
	);
	await getJob(unsetNamed.details.id).done;

	// Case B: utility-model installed AND configured -> direct-instruction system prompt (no "You are"),
	// caps title to at most 20 words, and updates both job.name and tmux window name.
	completeCalls = [];
	const twentyFiveWords = Array.from({ length: 25 }, (_, i) => `w${i + 1}`).join(" ");
	const expectedTwentyWords = Array.from({ length: 20 }, (_, i) => `w${i + 1}`).join(" ");
	globalThis.__utilityStub = {
		getConfig: () => ({ model: "cpa/fast", thinkingLevel: "off" }),
		resolve: () => ({ model: { provider: "cpa", id: "fast" }, thinkingLevel: "off", source: "utility" }),
		completeText: async (_ctx, opts) => {
			completeCalls.push(opts);
			return { text: `"${twentyFiveWords}"\nextra explanation` };
		},
	};
	const autoNamed = await call("job_start", "u2", { command: "sleep 0.3; printf ok" });
	await waitFor(() => getJob(autoNamed.details.id).name === expectedTwentyWords);
	assert.equal(completeCalls.length, 1);
	assert.doesNotMatch(completeCalls[0].systemPrompt, /you are/i, "system prompt must not use persona framing");
	assert.match(completeCalls[0].systemPrompt, /20 words/);
	assert.equal(completeCalls[0].fallbackToMain, false);
	assert.equal(
		tmuxOut(["display-message", "-p", "-t", autoNamed.details.tmuxWindowId, "#{window_name}"], tmuxSocket),
		expectedTwentyWords,
	);
	await getJob(autoNamed.details.id).done;

	// Case C: manual job_rename beats a slow in-flight utility-model response.
	globalThis.__utilityStub = {
		getConfig: () => ({ model: "cpa/fast", thinkingLevel: "off" }),
		resolve: () => ({ model: { provider: "cpa", id: "fast" }, thinkingLevel: "off", source: "utility" }),
		completeText: async () => {
			await new Promise((resolve) => setTimeout(resolve, 150));
			return { text: "stale-auto-name" };
		},
	};
	const raced = await call("job_start", "u3", { command: "sleep 0.4" });
	await call("job_rename", "r2", { id: raced.details.id, name: "manual-wins" });
	await new Promise((resolve) => setTimeout(resolve, 220));
	assert.equal(getJob(raced.details.id).name, "manual-wins");
	assert.equal(
		tmuxOut(["display-message", "-p", "-t", raced.details.tmuxWindowId, "#{window_name}"], tmuxSocket),
		"manual-wins",
	);
	await getJob(raced.details.id).done;
	delete globalThis.__utilityStub;

	// One-shot modes hold settlement until pending jobs finish, so completion can trigger a turn.
	const slow = await call("job_start", "s3", { command: "sleep 0.4", name: "slow" });
	const holdStart = Date.now();
	const settle = await session.extensionRunner.emitBoundary({ type: "agent_before_settle" }, () => ({}));
	assert.equal(settle.continue, true);
	assert.ok(Date.now() - holdStart >= 200, "settlement was held until the job exited");
	await waitFor(() => existsSync(join(slow.details.dir, "status")));

	// A job that outlives its heartbeat interval surfaces a per-job liveness nudge instead of hanging.
	notified.length = 0;
	const stuck = await call("job_start", "s8", { command: "sleep 30", name: "stuck" });
	const hbStart = Date.now();
	const hb = await session.extensionRunner.emitBoundary({ type: "agent_before_settle" }, () => ({}));
	assert.equal(hb.continue, true);
	assert.ok(Date.now() - hbStart >= 800, "settlement held until the heartbeat interval elapsed");
	assert.ok(
		notified.some((text) => /Liveness check/.test(text) && /stuck/.test(text)),
		`expected a liveness heartbeat: ${notified.join(" | ")}`,
	);
	const stuckJob = getJob(stuck.details.id);
	stuckJob.kill();
	await stuckJob.done;
	await new Promise((resolve) => setTimeout(resolve, 50));

	// A watched job notifies once and reflects subsequent job_rename in its notification header.
	notified.length = 0;
	const watchedJob = await call("job_start", "s4", { command: "sleep 0.25; printf 'done\\n'", name: "watched" });
	await call("job_watch", "s5", { id: watchedJob.details.id, timeout: 5 });
	await call("job_rename", "s5r", { id: watchedJob.details.id, name: "watched-renamed" });
	await waitFor(() => existsSync(join(watchedJob.details.dir, "status")));
	await waitFor(() => notified.length >= 1);
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.equal(notified.length, 1, `expected one notification, got ${notified.length}: ${notified.join(" | ")}`);
	assert.match(notified[0], /watched-renamed/);

	// Replay: output produced before the watch attached is still delivered.
	notified.length = 0;
	const early = await call("job_start", "s6", {
		command: "printf 'early-1\\nearly-2\\n'; sleep 0.4; printf 'late\\n'",
		name: "replay",
	});
	await new Promise((resolve) => setTimeout(resolve, 180));
	await call("job_watch", "s7", { id: early.details.id, timeout: 5 });
	await waitFor(() => existsSync(join(early.details.dir, "status")));
	await waitFor(() => notified.some((text) => /late/.test(text)));
	const replayed = notified.join("\n");
	assert.match(replayed, /early-1/);
	assert.match(replayed, /early-2/);
	assert.match(replayed, /late/);

	// job_watch is accepted for any known job (it stops immediately once the job has exited).
	const watched = await call("job_watch", "s2", { id, timeout: 1 });
	assert.match(watched.content[0].text, /Watching/);

	// Jobs see the same session environment as the bash tool (so $PI_SESSION_ID works).
	const envJob = await call("job_start", "s10", { command: "printf '%s' \"$PI_SESSION_ID\"", name: "env" });
	await waitFor(() => existsSync(join(envJob.details.dir, "status")));
	assert.equal(readFileSync(join(envJob.details.dir, "stdout"), "utf8"), session.sessionManager.getSessionId());

	// Execution supplies truthful display-only stop outcomes without changing the agent-facing text.
	const stoppable = await call("job_start", "s11", { command: "sleep 30", name: "stoppable" });
	const stopped = await call("job_stop", "s12", { id: stoppable.details.id });
	assert.match(stopped.content[0].text, /stopped: killed by SIGTERM/);
	assert.equal(stopped.details.summary, "stopped: killed by SIGTERM");
	const alreadyStopped = await call("job_stop", "s13", { id: stoppable.details.id });
	assert.match(alreadyStopped.content[0].text, /already finished: killed by SIGTERM/);
	assert.equal(alreadyStopped.details.summary, "already finished: killed by SIGTERM");

	// bash stays native, but a missing timeout is filled in, and the timeout error routes to jobs.
	const toolCall = { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: "sleep 200" } };
	assert.equal(await runner.emitToolCall(toolCall), undefined);
	assert.equal(toolCall.input.timeout, 120);
	const timedOut = await runner.emitToolResult({
		type: "tool_result",
		toolCallId: "t2",
		toolName: "bash",
		input: { command: "sleep 200" },
		content: [{ type: "text", text: "Command timed out after 120 seconds" }],
		isError: true,
	});
	assert.match(timedOut.content.at(-1).text, /job_start/);

	assert.deepEqual(errors, []);
});

test("jobs TUI widget mounts, highlights live tmux count + attach command, and /jobs rename works", { skip: !sdkPath }, async (t) => {
	const sdk = await import(pathToFileURL(sdkPath).href);
	const { getJob, registry } = await import("../jobs.ts");
	const base = mkdtempSync(join(homedir(), ".cache", "pi-jobs-tui-int-"));
	const cwd = join(base, "project");
	const agentDir = join(base, "agent");
	const tmuxSocket = `pi-jobs-tui-${randomBytes(4).toString("hex")}`;
	mkdirSync(cwd);
	mkdirSync(agentDir);

	const previousRuntimeDir = process.env.XDG_RUNTIME_DIR;
	const previousTmuxSocket = process.env.PI_JOBS_TMUX_SOCKET;
	const previousTmux = process.env.TMUX;
	const previousPane = process.env.TMUX_PANE;
	registry.jobs.clear();
	registry.onExit();
	process.env.XDG_RUNTIME_DIR = base;
	process.env.PI_JOBS_TMUX_SOCKET = tmuxSocket;
	delete process.env.TMUX;
	delete process.env.TMUX_PANE;

	let session;
	t.after(() => {
		session?.dispose?.();
		registry.onExit();
		registry.jobs.clear();
		try {
			execFileSync("tmux", ["-L", tmuxSocket, "kill-server"], { stdio: "ignore" });
		} catch {}
		if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = previousRuntimeDir;
		if (previousTmuxSocket === undefined) delete process.env.PI_JOBS_TMUX_SOCKET;
		else process.env.PI_JOBS_TMUX_SOCKET = previousTmuxSocket;
		if (previousTmux === undefined) delete process.env.TMUX;
		else process.env.TMUX = previousTmux;
		if (previousPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = previousPane;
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
		additionalExtensionPaths: [new URL("../index.ts", import.meta.url).pathname],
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

	const widgets = new Map();
	const notices = [];
	let renderRequests = 0;
	const plainTheme = { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s };
	const fakeTui = { requestRender: () => { renderRequests++; } };

	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			select: async () => undefined,
			confirm: async () => false,
			input: async () => undefined,
			notify: (msg, type) => notices.push({ msg, type }),
			onTerminalInput: () => () => {},
			setStatus: () => {},
			setWorkingMessage: () => {},
			setWorkingVisible: () => {},
			setWorkingIndicator: () => {},
			setHiddenThinkingLabel: () => {},
			setWidget: (key, content, opts) => {
				if (content === undefined) widgets.delete(key);
				else widgets.set(key, { component: typeof content === "function" ? content(fakeTui, plainTheme) : content, opts });
			},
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
			theme: plainTheme,
			getAllThemes: () => [],
			getTheme: () => undefined,
			setTheme: () => ({ success: false }),
			getToolsExpanded: () => false,
			setToolsExpanded: () => {},
		},
	});
	registry.notify = () => {};

	assert.equal(widgets.has("jobs-tmux"), false, "widget hidden when there are no jobs");

	const runner = session.extensionRunner;
	const ctx = runner.createToolContext("tui-test");
	const started = await session.getToolDefinition("job_start").execute("t1", { command: "sleep 30", name: "dev-srv" }, undefined, undefined, ctx);

	const entry = widgets.get("jobs-tmux");
	assert.ok(entry, "tmux widget mounted once first job starts");
	assert.equal(entry.opts?.placement, "belowEditor");
	const renderedRunning = entry.component.render(160).map(stripVTControlCharacters).join("\n");
	assert.match(renderedRunning, /tmux jobs: 1 running/);
	assert.match(renderedRunning, new RegExp(`tmux -L ${tmuxSocket} attach -t ${started.details.tmuxSession}`));

	// /jobs lists tmux attach command and /jobs rename updates both job and tmux window.
	const jobsCmd = runner.getCommand("jobs");
	const cmdCtx = runner.createCommandContext();
	notices.length = 0;
	await jobsCmd.handler("", cmdCtx);
	assert.match(notices[0].msg, /dev-srv/);
	assert.match(notices[0].msg, new RegExp(`attach -t ${started.details.tmuxSession}`));

	await jobsCmd.handler(`rename ${started.details.id} api-server`, cmdCtx);
	assert.equal(getJob(started.details.id).name, "api-server");
	assert.equal(tmuxOut(["display-message", "-p", "-t", started.details.tmuxWindowId, "#{window_name}"], tmuxSocket), "api-server");

	// Stopping the job triggers widget redraw showing 0 running · 1 done.
	const beforeRenders = renderRequests;
	await session.getToolDefinition("job_stop").execute("t2", { id: started.details.id }, undefined, undefined, ctx);
	assert.ok(renderRequests > beforeRenders);
	const renderedDone = entry.component.render(160).map(stripVTControlCharacters).join("\n");
	assert.match(renderedDone, /tmux jobs: 0 running · 1 done/);

	// Regression: an in-process secondary AgentSession (e.g. /btw) loading jobs must NOT hijack
	// registry.notify or registry.onChange away from the primary TUI session.
	const mainNotifications = [];
	registry.notify = (text) => mainNotifications.push(text);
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
	await sideSession.bindExtensions({ mode: "print" });
	sideSession.dispose();

	const rendersBeforeAfterSide = renderRequests;
	const postSide = await session.getToolDefinition("job_start").execute("t3", { command: "printf 'still-notifies\\n'", name: "post-btw" }, undefined, undefined, ctx);
	await waitFor(() => mainNotifications.some((m) => /post-btw/.test(m)));
	assert.ok(renderRequests > rendersBeforeAfterSide, "primary TUI widget still receives onChange after /btw dispose");
	await getJob(postSide.details.id).done;

	entry.component.dispose?.();

	// Regression: job settlement after session disposal (stale ctx.mode getter) must not throw.
	session.dispose();
	session = undefined;
	assert.doesNotThrow(() => registry.onChange());
});
