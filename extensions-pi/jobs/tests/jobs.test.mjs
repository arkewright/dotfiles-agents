import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

// Isolate the job root and tmux server before the engine computes them.
const base = mkdtempSync(join(homedir(), ".cache", "pi-jobs-test-"));
const tmuxSocket = `pi-jobs-unit-${randomBytes(4).toString("hex")}`;
process.env.XDG_RUNTIME_DIR = base;
process.env.PI_JOBS_TMUX_SOCKET = tmuxSocket;
delete process.env.TMUX;
delete process.env.TMUX_PANE;
delete process.env.PI_JOBS_TMUX_SESSION;

const {
	describeStatus,
	getJob,
	getTmuxSession,
	groupAlive,
	listJobs,
	readTail,
	readTailSeed,
	registry,
	rootDir,
	startJob,
	tmuxAttachCommand,
} = await import("../jobs.ts");

const shell = { shell: "/bin/sh", args: ["-c"], commandTransport: "argv" };

function start(command, options = {}) {
	return startJob({ command, cwd: base, shell, ...options });
}

function tmuxOut(args, socket = tmuxSocket) {
	return execFileSync("tmux", ["-L", socket, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		env: { ...process.env, TMUX: "", TMUX_PANE: "" },
	}).trim();
}

async function waitFor(predicate, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error("waitFor timed out");
}

test.after(() => {
	try {
		execFileSync("tmux", ["-L", tmuxSocket, "kill-server"], { stdio: "ignore" });
	} catch {}
	rmSync(base, { recursive: true, force: true });
});

test("runs a command to completion in tmux and writes its companion files", async () => {
	const job = await start("printf 'hello\\n'; printf 'oops\\n' >&2; sleep 0.1; printf 'bye\\n'", { name: "build" });
	job.detach();
	const status = await job.done;
	assert.equal(status.code, 0);
	assert.equal(status.timedOut, false);
	assert.equal(job.running, false);
	assert.equal(readTail(job.stdoutPath, 10), "hello\nbye");
	assert.equal(dirname(job.stdoutPath), join(base, "pi-jobs", job.id));
	assert.equal(statSync(job.dir).mode & 0o777, 0o700);
	assert.equal(statSync(join(base, "pi-jobs")).isDirectory(), true);

	assert.equal(readFileSync(job.pgidPath, "utf8").trim(), String(job.pid));
	assert.equal(readFileSync(job.commandPath, "utf8").trim(), job.command);
	assert.equal(readFileSync(job.namePath, "utf8").trim(), "build");
	assert.match(readFileSync(job.startedPath, "utf8"), /^\d{4}-\d\d-\d\dT/);
	assert.match(readFileSync(job.stderrPath, "utf8"), /oops/);
	await waitFor(() => existsSync(job.statusPath));
	assert.match(readFileSync(job.statusPath, "utf8"), /exit 0/);

	assert.equal(getJob(job.id), job);
	assert.ok(listJobs().includes(job));
});

test("runs multiple jobs in different windows of the same tmux session and keeps window name synced on rename", async () => {
	const j1 = await start("sleep 30");
	const j2 = await start("sleep 30", { name: "worker" });
	j1.detach();
	j2.detach();
	try {
		assert.equal(j1.tmuxSession, j2.tmuxSession);
		assert.notEqual(j1.tmuxWindowId, j2.tmuxWindowId);
		assert.match(j1.name, /^[0-9a-f]{8}$/, "unnamed job starts with a random hex string");
		assert.equal(tmuxOut(["display-message", "-p", "-t", j1.tmuxWindowId, "#{window_name}"]), j1.name);
		assert.equal(tmuxOut(["display-message", "-p", "-t", j1.tmuxWindowId, "#{pane_title}"]), j1.name);
		assert.equal(tmuxOut(["display-message", "-p", "-t", j2.tmuxWindowId, "#{window_name}"]), "worker");
		assert.equal(tmuxOut(["display-message", "-p", "-t", j2.tmuxWindowId, "#{pane_title}"]), "worker");

		// Renaming updates job.name, companion name file, and tmux window name + pane title identically.
		const renamed = j1.rename("compile-tests");
		assert.equal(renamed, "compile-tests");
		assert.equal(j1.name, "compile-tests");
		assert.equal(readFileSync(j1.namePath, "utf8").trim(), "compile-tests");
		assert.equal(tmuxOut(["display-message", "-p", "-t", j1.tmuxWindowId, "#{window_name}"]), "compile-tests");
		assert.equal(tmuxOut(["display-message", "-p", "-t", j1.tmuxWindowId, "#{pane_title}"]), "compile-tests");

		assert.equal(tmuxAttachCommand(j1.tmuxSession), `tmux attach -t ${j1.tmuxSession}`);
		assert.equal(tmuxAttachCommand(j1.tmuxSession, tmuxSocket), `tmux -L ${tmuxSocket} attach -t ${j1.tmuxSession}`);
	} finally {
		j1.kill();
		j2.kill();
		await j1.done;
		await j2.done;
	}
});

test("reuses the current tmux session without creating a new session when already inside tmux", async () => {
	const nestedSocket = `pi-jobs-nested-${randomBytes(4).toString("hex")}`;
	const savedSocket = process.env.PI_JOBS_TMUX_SOCKET;
	const savedTmux = process.env.TMUX;
	const savedPane = process.env.TMUX_PANE;
	const savedTmuxState = registry.tmux;
	const savedWindows = new Set(registry.tmuxWindows);

	try {
		const info = execFileSync(
			"tmux",
			["-L", nestedSocket, "new-session", "-d", "-s", "user-session", "-n", "shell", "-P", "-F", "#{socket_path}|#{pid}|#{pane_id}", "sleep 60"],
			{ encoding: "utf8", env: { ...process.env, TMUX: "", TMUX_PANE: "" } },
		).trim();
		const [socketPath, serverPid, paneId] = info.split("|");

		registry.tmux = undefined;
		registry.tmuxWindows.clear();
		process.env.PI_JOBS_TMUX_SOCKET = nestedSocket;
		process.env.TMUX = `${socketPath},${serverPid},0`;
		process.env.TMUX_PANE = paneId;

		const job = await start("sleep 30", { name: "in-existing" });
		job.detach();

		assert.equal(job.tmuxSession, "user-session");
		assert.equal(getTmuxSession()?.inCurrentTmux, true);
		assert.equal(getTmuxSession()?.owned, false);

		// If the user renames their current tmux session mid-flight, new jobs follow the renamed session.
		tmuxOut(["rename-session", "-t", "=user-session", "renamed-user-session"], nestedSocket);
		const job2 = await start("sleep 30", { name: "after-session-rename" });
		job2.detach();
		assert.equal(job2.tmuxSession, "renamed-user-session");
		assert.equal(getTmuxSession()?.inCurrentTmux, true);
		assert.equal(getTmuxSession()?.owned, false);

		// Still only ONE session in tmux (no ghost session was created).
		const sessions = tmuxOut(["list-sessions", "-F", "#{session_name}"], nestedSocket).split("\n");
		assert.deepEqual(sessions, ["renamed-user-session"]);
		assert.equal(tmuxOut(["display-message", "-p", "-t", job.tmuxWindowId, "#{window_name}"], nestedSocket), "in-existing");

		// Simulate Pi exit: removes the job windows, but MUST NOT kill the user's pre-existing tmux session!
		registry.onExit();
		await job.done;
		await job2.done;
		const sessionsAfter = tmuxOut(["list-sessions", "-F", "#{session_name}"], nestedSocket).split("\n");
		assert.deepEqual(sessionsAfter, ["renamed-user-session"], "pre-existing user tmux session survives Pi exit");
		const windowsAfter = tmuxOut(["list-windows", "-t", "=renamed-user-session", "-F", "#{window_name}"], nestedSocket).split("\n");
		assert.deepEqual(windowsAfter, ["shell"], "only job windows removed on exit");
	} finally {
		registry.tmux = savedTmuxState;
		registry.tmuxWindows.clear();
		for (const w of savedWindows) registry.tmuxWindows.add(w);
		process.env.PI_JOBS_TMUX_SOCKET = savedSocket;
		if (savedTmux === undefined) delete process.env.TMUX;
		else process.env.TMUX = savedTmux;
		if (savedPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = savedPane;
		try {
			execFileSync("tmux", ["-L", nestedSocket, "kill-server"], { stdio: "ignore" });
		} catch {}
	}
});

test("pty mode gives child the tmux pane native PTY and syncs external $PI_JOB_DIR/name updates", async () => {
	const outFile = join(base, "pty-check.json");
	const scriptFile = join(base, "pty-probe.cjs");
	writeFileSync(
		scriptFile,
		[
			'const fs = require("node:fs");',
			`fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({`,
			"  inTTY: Boolean(process.stdin.isTTY),",
			"  outTTY: Boolean(process.stdout.isTTY),",
			"  jobId: process.env.PI_JOB_ID,",
			"  jobDir: process.env.PI_JOB_DIR,",
			"}));",
			'fs.writeFileSync(process.env.PI_JOB_DIR + "/name", "child-renamed\\n");',
			"setTimeout(() => {}, 5000);",
		].join("\n"),
	);
	const job = await start(`${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)}`, {
		name: "pty-init",
		pty: true,
	});
	job.detach();
	try {
		await waitFor(() => existsSync(outFile));
		const probe = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(probe.inTTY, true, "pty job must see real stdin TTY");
		assert.equal(probe.outTTY, true, "pty job must see real stdout TTY");
		assert.equal(probe.jobId, job.id);
		assert.equal(probe.jobDir, job.dir);

		// Child wrote to $PI_JOB_DIR/name -> parent syncs job.name and tmux window name automatically.
		await waitFor(() => job.name === "child-renamed");
		assert.equal(tmuxOut(["display-message", "-p", "-t", job.tmuxWindowId, "#{window_name}"]), "child-renamed");

		// SIGTERM stops the PTY job cleanly without flagging lingering runner.
		job.signal("SIGTERM");
		const status = await job.done;
		assert.equal(status.leftRunning, false);
	} finally {
		if (job.running) {
			job.kill();
			await job.done;
		}
	}
});

test("pty mode supports stdin commandTransport shells and closes finished windows even with global remain-on-exit on", async () => {
	const marker = join(base, "pty-stdin-transport.txt");
	const keeper = await start("sleep 30", { name: "keeper" });
	keeper.detach();
	try {
		tmuxOut(["set-option", "-g", "remain-on-exit", "on"]);
		const job = await startJob({
			command: `printf 'ok-pty-stdin' > ${JSON.stringify(marker)}`,
			cwd: base,
			shell: { shell: "/bin/sh", args: ["-s"], commandTransport: "stdin" },
			name: "pty-stdin",
			pty: true,
		});
		job.detach();
		const status = await job.done;
		assert.equal(status.code, 0);
		assert.equal(readFileSync(marker, "utf8"), "ok-pty-stdin");
		await waitFor(() => {
			const windows = tmuxOut(["list-windows", "-t", `=${job.tmuxSession}`, "-F", "#{window_id}"]).split("\n");
			return !windows.includes(job.tmuxWindowId);
		});
	} finally {
		try {
			tmuxOut(["set-option", "-g", "remain-on-exit", "off"]);
		} catch {}
		keeper.kill();
		await keeper.done;
	}
});

test("falls back to a uid-scoped tmpdir when XDG_RUNTIME_DIR is unset", () => {
	const saved = process.env.XDG_RUNTIME_DIR;
	delete process.env.XDG_RUNTIME_DIR;
	try {
		assert.equal(rootDir(), join(tmpdir(), `pi-jobs-${process.getuid()}`));
	} finally {
		process.env.XDG_RUNTIME_DIR = saved;
	}
});

test("kills a process group with SIGKILL", async () => {
	const job = await start("sleep 30");
	job.detach();
	job.kill();
	const status = await job.done;
	assert.equal(status.signal, "SIGKILL");
	assert.equal(groupAlive(job.pid), false);
});

test("sends a signal to the process group", async () => {
	const job = await start("trap 'echo caught; exit 0' TERM; sleep 30");
	job.detach();
	await new Promise((resolve) => setTimeout(resolve, 150));
	job.signal("SIGTERM");
	const status = await job.done;
	assert.equal(status.code, 0);
	assert.equal(readTail(job.stdoutPath, 10), "caught");
});

test("kills a job after its timeout and handles huge finite timeouts without 32-bit overflow", async () => {
	const shortJob = await start("sleep 30", { timeoutSeconds: 0.25 });
	shortJob.detach();
	const status = await shortJob.done;
	assert.equal(status.timedOut, true);
	assert.equal(groupAlive(shortJob.pid), false);

	// > 24.8 days (2_147_483s) would overflow Node's 32-bit setTimeout if not chained.
	const hugeJob = await start("sleep 30", { timeoutSeconds: 3_000_000 });
	hugeJob.detach();
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.equal(hugeJob.running, true, "huge finite timeout must not overflow to 1ms");
	hugeJob.kill();
	await hugeJob.done;
});

test("heartbeat backoff arms from job start, doubles, and caps", async () => {
	const job = await start("sleep 30");
	job.detach();
	assert.equal(job.heartbeatAt, undefined);
	assert.equal(job.heartbeatDue(Date.now()), false);

	job.scheduleHeartbeat(120);
	assert.equal(job.heartbeatSeconds, 120);
	assert.equal(job.heartbeatAt, job.startedAt + 120_000);
	assert.equal(job.heartbeatDue(job.startedAt + 119_999), false);
	assert.equal(job.heartbeatDue(job.startedAt + 120_000), true);

	const now = job.startedAt + 120_000;
	job.advanceHeartbeat(now, 3600);
	assert.equal(job.heartbeatSeconds, 240);
	assert.equal(job.heartbeatAt, now + 240_000);

	let t = now;
	for (let i = 0; i < 10; i++) {
		job.advanceHeartbeat(t, 3600);
		t = job.heartbeatAt;
	}
	assert.equal(job.heartbeatSeconds, 3600);
	assert.equal(job.heartbeatAt, t);

	const idle = await start("sleep 30");
	idle.detach();
	idle.scheduleHeartbeat(0);
	assert.equal(idle.heartbeatAt, undefined);

	job.kill();
	idle.kill();
	await job.done;
	await idle.done;
});

test("readTail returns the last lines and tolerates a missing file", () => {
	const path = join(base, "tail.txt");
	writeFileSync(path, "a\nb\nc\nd\n");
	assert.equal(readTail(path, 2), "c\nd");
	assert.equal(readTail(join(base, "missing.txt"), 2), "");
});

test("readTailSeed keeps recent complete lines, holds the partial, and reports the resume offset", () => {
	const path = join(base, "seed.txt");
	writeFileSync(path, "a\nb\nc\npart");
	const seed = readTailSeed(path, 2);
	assert.deepEqual(seed.seedLines, ["b", "c"]);
	assert.equal(seed.partial, "part");
	assert.equal(seed.offset, statSync(path).size);

	writeFileSync(path, "a\nb\n");
	assert.deepEqual(readTailSeed(path, 5), { seedLines: ["a", "b"], partial: "", offset: statSync(path).size });

	assert.deepEqual(readTailSeed(join(base, "missing.txt"), 2), { seedLines: [], partial: "", offset: 0 });
});

test("describeStatus covers exit codes and signals", () => {
	assert.equal(describeStatus({ code: 0, signal: null, timedOut: false, leftRunning: false }), "exit 0");
	assert.equal(describeStatus({ code: null, signal: "SIGTERM", timedOut: false, leftRunning: false }), "killed by SIGTERM");
});

test("cleanup removes each job directory as a unit and destroys owned tmux session", async () => {
	const job = await start("printf 'done\\n'");
	job.detach();
	await job.done;
	await waitFor(() => existsSync(job.statusPath));

	const root = rootDir();
	assert.equal(readdirSync(root).every((name) => statSync(join(root, name)).isDirectory()), true);
	assert.equal(job.stdoutPath.startsWith(job.dir + "/"), true);

	const sessionName = job.tmuxSession;
	registry.onExit();
	assert.equal(existsSync(job.dir), false, "job directory removed as a unit");
	assert.equal(existsSync(root), false, "shared root removed once empty");
	assert.throws(() => tmuxOut(["has-session", "-t", `=${sessionName}`]), "owned tmux session removed on exit");
});
