/**
 * Job engine for the jobs extension: every background command runs in a tmux window (inside the
 * current tmux session when Pi already runs in tmux, or in one shared per-Pi tmux session
 * otherwise), in its own detached process group, with output under `$XDG_RUNTIME_DIR/pi-jobs/<id>/`
 * (or a uid-scoped tmpdir fallback). Process-wide state lives on `globalThis` so it survives
 * `/reload`. On Pi exit, live jobs are killed, owned tmux resources are cleaned up, and files this
 * process created are removed.
 *
 * Dependency-free on purpose: the shell config is injected (or resolved lazily from pi), so the
 * engine can be unit-tested with `node --test` without resolving the pi package.
 */

import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	type FSWatcher,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_RETAINED_JOBS = 64;
const LINGER_PRUNE_MS = 10_000;
/** Node.js setTimeout 32-bit signed int ceiling (~24.8 days). Chained so huge finite timeouts never overflow. */
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_UNIX_SOCKET_BYTES = 95;
const RUNNER_CONNECT_TIMEOUT_MS = 10_000;
const TMUX_CMD_TIMEOUT_MS = 5_000;
const MAX_JOB_NAME_LEN = 200;

const RUNNER_PATH = fileURLToPath(new URL("./tmux-runner.mjs", import.meta.url));

/**
 * Jobs root: `$XDG_RUNTIME_DIR/pi-jobs`, the per-user, ephemeral directory the system already owns
 * and keeps private (0700). Job output is private by inheritance, so no sticky/world-writable mode
 * or chmod dance is needed. When the variable is unset (macOS, minimal containers), fall back to a
 * uid-scoped directory under tmpdir(). Resolved per call so tests can point it at a fixture.
 */
export function rootDir(): string {
	const runtime = process.env.XDG_RUNTIME_DIR;
	if (runtime && isAbsolute(runtime)) return join(runtime, "pi-jobs");
	return join(tmpdir(), `pi-jobs-${process.getuid?.() ?? "user"}`);
}

/** Create `path` (and parents) owner-only; reject an existing symlink or a foreign owner. */
export function ensurePrivateDir(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const stat = lstatSync(path);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Error(`Expected a directory, not a file or symlink: ${path}`);
	}
	if (process.getuid && stat.uid !== process.getuid()) {
		throw new Error(`Directory must be owned by you: ${path}`);
	}
}

/** Mirrors the host's ShellConfig so the engine stays dependency-free at load time. */
export interface ShellConfig {
	shell: string;
	args: string[];
	commandTransport?: "argv" | "stdin" | "env";
}

export interface JobStatus {
	code: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	/** Other processes in the group were still running when the command exited. */
	leftRunning: boolean;
}

export interface TmuxSessionInfo {
	sessionName: string;
	/** True when this Pi created the session and owns tearing it down on exit. */
	owned: boolean;
	/** True when Pi itself was launched inside this tmux session. */
	inCurrentTmux: boolean;
	/** Optional `-L <socket>` name (used for isolated tests or explicit socket overrides). */
	socket?: string;
}

export function killGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
	try {
		process.kill(-pid, signal);
	} catch {
		// Already gone.
	}
}

/** True while any process in the group is alive (the leader may already have exited). */
export function groupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch {
		return false;
	}
}

export function describeStatus(status: JobStatus): string {
	return status.code !== null ? `exit ${status.code}` : `killed by ${status.signal}`;
}

export function describeLeftRunning(pgid: number): string {
	return `processes started by this command are still running (process group ${pgid}; stop them with job_stop)`;
}

export function toExitCode(status: JobStatus): number {
	return status.code ?? 128 + (status.signal ? (osConstants.signals[status.signal] ?? 0) : 0);
}

/** Sanitize a job / tmux window name: strip ANSI/control chars, collapse spaces, clamp length. */
export function sanitizeJobName(raw: string): string | undefined {
	const cleaned = raw
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/[\x00-\x1f\x7f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return cleaned.length <= MAX_JOB_NAME_LEN ? cleaned : cleaned.slice(0, MAX_JOB_NAME_LEN).trimEnd();
}

export function tmuxSocketName(): string | undefined {
	const raw = process.env.PI_JOBS_TMUX_SOCKET?.trim();
	return raw ? raw : undefined;
}

function tmuxEnvForSocket(socket: string | undefined): NodeJS.ProcessEnv {
	if (!socket) return process.env;
	const rawTmux = process.env.TMUX;
	if (!rawTmux) return process.env;
	const ambientSocket = basename(rawTmux.split(",")[0] ?? "");
	if (ambientSocket === socket) return process.env;
	// Explicit test/override socket differs from ambient $TMUX; strip $TMUX so tmux honors -L cleanly.
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.TMUX;
	delete env.TMUX_PANE;
	return env;
}

function tmuxBaseArgs(socket: string | undefined): string[] {
	return socket ? ["-L", socket] : [];
}

function runTmux(args: string[], socket: string | undefined): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"tmux",
			[...tmuxBaseArgs(socket), ...args],
			{ encoding: "utf8", timeout: TMUX_CMD_TIMEOUT_MS, env: tmuxEnvForSocket(socket) },
			(error, stdout, stderr) => {
				if (error) {
					const detail = stderr?.trim() || error.message;
					const wrapped = new Error(`tmux ${args[0] ?? ""} failed: ${detail}`);
					(wrapped as NodeJS.ErrnoException).code = (error as NodeJS.ErrnoException).code;
					reject(wrapped);
					return;
				}
				resolve(stdout.trim());
			},
		);
	});
}

function runTmuxSync(args: string[], socket: string | undefined): string | undefined {
	try {
		return execFileSync("tmux", [...tmuxBaseArgs(socket), ...args], {
			encoding: "utf8",
			timeout: TMUX_CMD_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "pipe"],
			env: tmuxEnvForSocket(socket),
		}).trim();
	} catch {
		return undefined;
	}
}

function shellQuoteIfNeeded(value: string): string {
	if (/^[A-Za-z0-9._:@/-]+$/.test(value)) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Copyable command to attach to the tmux session running this Pi's jobs. */
export function tmuxAttachCommand(sessionName: string, socket?: string): string {
	const prefix = socket ? `tmux -L ${shellQuoteIfNeeded(socket)}` : "tmux";
	return `${prefix} attach -t ${shellQuoteIfNeeded(sessionName)}`;
}

/** Detect the tmux session Pi itself is currently running inside, if any. */
export function detectCurrentTmuxSession(socket = tmuxSocketName()): string | undefined {
	const rawTmux = process.env.TMUX?.trim();
	if (!rawTmux) return undefined;
	if (socket) {
		const ambientSocket = basename(rawTmux.split(",")[0] ?? "");
		if (ambientSocket !== socket) return undefined;
	}
	const pane = process.env.TMUX_PANE?.trim();
	const args = pane
		? ["display-message", "-p", "-t", pane, "#{session_name}"]
		: ["display-message", "-p", "#{session_name}"];
	const name = runTmuxSync(args, socket);
	return name && name.length > 0 ? name : undefined;
}

export interface RegistryOwner {
	id: symbol;
	isAlive: () => boolean;
}

export interface PendingJobNotification {
	sessionId?: string;
	text: string;
}

interface Registry {
	jobs: Map<string, Job>;
	files: Set<string>;
	lingeringGroups: Set<number>;
	activeControlCleanups: Set<() => void>;
	exitCleanups: Set<() => void>;
	tmux: TmuxSessionInfo | undefined;
	tmuxWindows: Set<string>;
	tmuxQueue: Promise<unknown>;
	/** Active primary session owner so secondary in-process sessions (e.g. /btw) never hijack callbacks. */
	owner: RegistryOwner | undefined;
	/** Active primary session ID for scoping cross-session notifications. */
	activeSessionId: string | undefined;
	/** Notifications buffered while `/reload` is rebinding the extension runtime. */
	pendingNotifications: PendingJobNotification[];
	/** Active `job_watch` count preserved across `/reload`. */
	activeWatchers: number;
	/** Parent job dir captured on child Pi startup so grandchild commands do not inherit `PI_JOB_DIR`. */
	parentJobDir: string | undefined;
	/** Delivery used for completion and watch notifications; replaced on primary extension load. */
	notify: (text: string) => void;
	/** UI refresh hook fired when job count, status, or names change; replaced on primary load. */
	onChange: () => void;
	onExit: () => void;
}

export const registry: Registry = ((globalThis as { __piJobs?: Registry }).__piJobs ??= (() => {
	const created: Registry = {
		jobs: new Map(),
		files: new Set(),
		lingeringGroups: new Set(),
		activeControlCleanups: new Set(),
		exitCleanups: new Set(),
		tmux: undefined,
		tmuxWindows: new Set(),
		tmuxQueue: Promise.resolve(),
		owner: undefined,
		activeSessionId: undefined,
		pendingNotifications: [],
		activeWatchers: 0,
		parentJobDir: undefined,
		notify: () => {},
		onChange: () => {},
		onExit: () => {},
	};
	process.once("exit", () => created.onExit());
	// Forget groups that died on their own, so a later reuse of the PGID is never killed.
	setInterval(() => {
		for (const pgid of created.lingeringGroups) if (!groupAlive(pgid)) created.lingeringGroups.delete(pgid);
	}, LINGER_PRUNE_MS).unref();
	return created;
})());

// Backfill fields if an older load created globalThis.__piJobs before /reload.
registry.tmuxWindows ??= new Set();
registry.tmuxQueue ??= Promise.resolve();
registry.activeWatchers ??= 0;
registry.onChange ??= () => {};
registry.activeControlCleanups ??= new Set();
registry.exitCleanups ??= new Set();
registry.pendingNotifications ??= [];

registry.onExit = () => {
	for (const job of registry.jobs.values()) {
		job.stopNameWatch();
		job.kill();
	}
	for (const pgid of registry.lingeringGroups) killGroup(pgid);
	for (const cleanupControl of [...registry.activeControlCleanups]) {
		try {
			cleanupControl();
		} catch {}
	}
	registry.activeControlCleanups.clear();
	for (const cleanup of [...registry.exitCleanups]) {
		try {
			cleanup();
		} catch {}
	}
	registry.exitCleanups.clear();

	const tmux = registry.tmux;
	if (tmux) {
		if (tmux.owned) {
			runTmuxSync(["kill-session", "-t", `=${tmux.sessionName}`], tmux.socket);
		} else {
			// Running inside a pre-existing user tmux session: kill ONLY the job windows we created.
			for (const windowId of registry.tmuxWindows) {
				runTmuxSync(["kill-window", "-t", windowId], tmux.socket);
			}
		}
		registry.tmux = undefined;
		registry.tmuxWindows.clear();
	}

	const dirs = new Set<string>();
	for (const file of registry.files) {
		rmSync(file, { force: true });
		dirs.add(dirname(file));
	}
	registry.files.clear();
	for (const dir of [...dirs, rootDir()]) {
		try {
			rmdirSync(dir);
		} catch {
			// Not empty: another pi process still has files there.
		}
	}
};

export function removeFile(path: string): void {
	rmSync(path, { force: true });
	registry.files.delete(path);
}

/** Active tmux session info for this Pi process (undefined until the first job starts). */
export function getTmuxSession(): TmuxSessionInfo | undefined {
	return registry.tmux;
}

function enqueueTmux<T>(fn: () => Promise<T>): Promise<T> {
	const next = registry.tmuxQueue.then(fn, fn);
	registry.tmuxQueue = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

async function resolveTmuxTarget(): Promise<TmuxSessionInfo> {
	const socket = tmuxSocketName();
	if (registry.tmux && registry.tmux.socket === socket) {
		return registry.tmux;
	}

	const currentSession = detectCurrentTmuxSession(socket);
	if (currentSession) {
		registry.tmux = {
			sessionName: currentSession,
			owned: false,
			inCurrentTmux: true,
			socket,
		};
		return registry.tmux;
	}

	const envSession = process.env.PI_JOBS_TMUX_SESSION?.trim();
	if (envSession) {
		const alreadyExists = runTmuxSync(["has-session", "-t", `=${envSession}`], socket) !== undefined;
		registry.tmux = {
			sessionName: envSession,
			owned: !alreadyExists,
			inCurrentTmux: false,
			socket,
		};
		return registry.tmux;
	}

	registry.tmux = {
		sessionName: `pi-jobs-${randomBytes(3).toString("hex")}`,
		owned: true,
		inCurrentTmux: false,
		socket,
	};
	return registry.tmux;
}

async function openTmuxWindow(options: {
	windowName: string;
	cwd: string;
	endpoint: string;
}): Promise<{ session: TmuxSessionInfo; windowId: string }> {
	return enqueueTmux(async () => {
		const session = await resolveTmuxTarget();
		const runnerArgs = [process.execPath, RUNNER_PATH, options.endpoint];
		const tryNewWindow = (targetSessionName: string) =>
			runTmux(
				[
					"new-window",
					"-d",
					"-t",
					`=${targetSessionName}:`,
					"-n",
					options.windowName,
					"-c",
					options.cwd,
					"-P",
					"-F",
					"#{window_id}",
					"--",
					...runnerArgs,
				],
				session.socket,
			);

		let windowId: string;
		try {
			windowId = await tryNewWindow(session.sessionName);
		} catch (newWindowError) {
			if ((newWindowError as NodeJS.ErrnoException).code === "ENOENT") {
				throw new Error("tmux is required to run background jobs, but `tmux` was not found in PATH.");
			}
			// If Pi runs inside tmux and the user renamed their current session, follow the rename first.
			const refreshedCurrent = session.inCurrentTmux ? detectCurrentTmuxSession(session.socket) : undefined;
			if (refreshedCurrent && refreshedCurrent !== session.sessionName) {
				session.sessionName = refreshedCurrent;
				windowId = await tryNewWindow(session.sessionName);
			} else {
				// Session does not exist yet (or was closed externally); create it lazily now.
				windowId = await runTmux(
					[
						"new-session",
						"-d",
						"-s",
						session.sessionName,
						"-n",
						options.windowName,
						"-c",
						options.cwd,
						"-P",
						"-F",
						"#{window_id}",
						"--",
						...runnerArgs,
					],
					session.socket,
				);
				// We created a fresh detached session ourselves, so we own tearing it down on exit.
				session.inCurrentTmux = false;
				session.owned = true;
			}
		}

		// Track immediately so an abrupt exit while applying window options still cleans up this window.
		registry.tmuxWindows.add(windowId);

		// Configure per-window options only (never mutate the user's whole tmux session).
		for (const [opt, val] of [
			["automatic-rename", "off"],
			["allow-rename", "off"],
			["allow-set-title", "off"],
			["remain-on-exit", "off"],
		] as const) {
			await runTmux(["set-window-option", "-t", windowId, opt, val], session.socket).catch(() => {});
		}
		await runTmux(["select-pane", "-t", windowId, "-T", options.windowName], session.socket).catch(() => {});

		return { session, windowId };
	});
}

function renameTmuxWindowSync(windowId: string, newName: string, socket: string | undefined): void {
	runTmuxSync(["rename-window", "-t", windowId, "--", newName], socket);
	try {
		runTmuxSync(["select-pane", "-t", windowId, "-T", newName], socket);
	} catch {
		// Pane may have already exited if the window closed.
	}
}

function killTmuxWindowSync(windowId: string, socket: string | undefined): void {
	runTmuxSync(["kill-window", "-t", windowId], socket);
	registry.tmuxWindows.delete(windowId);
}

interface ControlHandle {
	socket: Socket;
	onMessage: (listener: (msg: Record<string, unknown>) => void) => void;
	onClose: (listener: () => void) => void;
}

interface ControlServerHandle {
	endpoint: string;
	waitForRunner: (spec: Record<string, unknown>) => Promise<{ pid: number; runnerPid?: number; control: ControlHandle }>;
	abort: () => void;
}

async function startControlServer(dir: string): Promise<ControlServerHandle> {
	const sockPath = join(dir, "s");
	const useUnix = Buffer.byteLength(sockPath, "utf8") < MAX_UNIX_SOCKET_BYTES;
	const token = useUnix ? undefined : randomBytes(16).toString("hex");
	const server: Server = createServer();
	server.unref();

	let cleanedSock = false;
	const unlinkSock = () => {
		if (!useUnix || cleanedSock) return;
		cleanedSock = true;
		try {
			rmSync(sockPath, { force: true });
		} catch {
			// Already gone.
		}
	};

	const endpoint = await new Promise<string>((resolve, reject) => {
		server.once("error", (error) => {
			unlinkSock();
			reject(error);
		});
		if (useUnix) {
			server.listen(sockPath, () => resolve(`unix:${sockPath}`));
		} else {
			server.listen(0, "127.0.0.1", () => {
				const addr = server.address() as AddressInfo;
				resolve(`tcp:${addr.port}:${token}`);
			});
		}
	});

	let activeSocket: Socket | undefined;
	const closeServer = () => {
		registry.activeControlCleanups.delete(closeServer);
		try {
			server.close();
		} catch {}
		unlinkSock();
	};
	registry.activeControlCleanups.add(closeServer);

	const waitForRunner = (spec: Record<string, unknown>) =>
		new Promise<{ pid: number; runnerPid?: number; control: ControlHandle }>((resolve, reject) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				closeServer();
				activeSocket?.destroy();
				reject(new Error(`Timed out waiting for tmux job runner to start (${RUNNER_CONNECT_TIMEOUT_MS / 1000}s)`));
			}, RUNNER_CONNECT_TIMEOUT_MS);
			timer.unref();

			const fail = (error: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				closeServer();
				activeSocket?.destroy();
				reject(error);
			};

			server.on("connection", (socket) => {
				socket.on("error", () => {});
				let authed = useUnix;
				let specSent = false;
				let buffer = "";
				const listeners = new Set<(msg: Record<string, unknown>) => void>();
				const closeListeners = new Set<() => void>();

				const control: ControlHandle = {
					socket,
					onMessage: (fn) => listeners.add(fn),
					onClose: (fn) => closeListeners.add(fn),
				};

				const dispatchSpec = () => {
					if (specSent) return;
					specSent = true;
					activeSocket = socket;
					closeServer();
					socket.write(`${JSON.stringify({ type: "spec", spec })}\n`);
				};

				if (authed) dispatchSpec();

				socket.on("data", (chunk) => {
					buffer += chunk.toString("utf8");
					if (!authed && buffer.length > 4096) {
						socket.destroy();
						return;
					}
					for (;;) {
						const nl = buffer.indexOf("\n");
						if (nl < 0) break;
						const line = buffer.slice(0, nl);
						buffer = buffer.slice(nl + 1);
						if (!line) continue;
						let msg: Record<string, unknown>;
						try {
							msg = JSON.parse(line) as Record<string, unknown>;
						} catch {
							continue;
						}
						if (!authed) {
							if (msg.type === "auth" && msg.token === token) {
								authed = true;
								dispatchSpec();
							} else {
								socket.destroy();
							}
							continue;
						}
						if (!settled) {
							if (msg.type === "spawn" && typeof msg.pid === "number") {
								settled = true;
								clearTimeout(timer);
								resolve({
									pid: msg.pid,
									runnerPid: typeof msg.runnerPid === "number" ? msg.runnerPid : undefined,
									control,
								});
								continue;
							}
							if (msg.type === "error") {
								const err = new Error(typeof msg.message === "string" ? msg.message : "command failed to start");
								if (typeof msg.code === "string") (err as NodeJS.ErrnoException).code = msg.code;
								fail(err);
								continue;
							}
						}
						for (const fn of listeners) fn(msg);
					}
				});

				socket.once("close", () => {
					if (!settled) {
						fail(new Error("tmux job runner exited before starting command"));
						return;
					}
					for (const fn of closeListeners) fn();
				});
			});
		});

	return {
		endpoint,
		waitForRunner,
		abort: () => {
			closeServer();
			activeSocket?.destroy();
		},
	};
}

/** One background command from spawn to exit: a stable id, tmux window, deadline, and exit status. */
export class Job {
	readonly id: string;
	readonly pid: number;
	readonly command: string;
	/** Job name — kept strictly equal to the tmux window name and updatable via `rename()`. */
	name: string;
	/** True when `job_start` was given an explicit `name`; false when initialized with a random string. */
	readonly explicitName: boolean;
	/** Monotonically incremented on every rename so stale async naming responses never overwrite newer names. */
	nameVersion = 0;
	readonly dir: string;
	readonly startedAt: number;
	readonly pty: boolean;
	readonly tmuxSession: string;
	readonly tmuxWindowId: string;
	readonly tmuxSocket: string | undefined;
	readonly sessionId: string | undefined;
	/** Set once the model has been given the final status, so completion is not delivered twice. */
	observed = false;
	/** Live `job_watch` subscriptions; while any is active it owns the job's exit notification. */
	watchers = 0;
	/** Absolute ms when the next liveness heartbeat is due; undefined when unscheduled. */
	heartbeatAt: number | undefined;
	/** Current liveness backoff in seconds; doubles on each delivered heartbeat up to a cap. */
	heartbeatSeconds = 0;
	status: JobStatus | undefined;
	readonly done: Promise<JobStatus>;
	private control: ControlHandle;
	private nameWatcher: FSWatcher | undefined;
	private timedOut = false;
	private killed = false;
	private deadlineAt: number | undefined;
	private deadline: NodeJS.Timeout | undefined;

	constructor(
		control: ControlHandle,
		options: {
			id: string;
			pid: number;
			command: string;
			name: string;
			explicitName: boolean;
			pty: boolean;
			dir: string;
			tmuxSession: string;
			tmuxWindowId: string;
			tmuxSocket?: string;
			sessionId?: string;
			timeoutSeconds?: number;
			reapGroup?: boolean;
		},
	) {
		this.control = control;
		this.id = options.id;
		this.pid = options.pid;
		this.command = options.command;
		this.name = options.name;
		this.explicitName = options.explicitName;
		this.pty = options.pty;
		this.dir = options.dir;
		this.startedAt = Date.now();
		this.tmuxSession = options.tmuxSession;
		this.tmuxWindowId = options.tmuxWindowId;
		this.tmuxSocket = options.tmuxSocket;
		this.sessionId = options.sessionId;

		if (options.timeoutSeconds !== undefined && Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0) {
			this.deadlineAt = this.startedAt + options.timeoutSeconds * 1000;
			this.armDeadline();
		}

		this.done = new Promise((resolve) => {
			let settled = false;
			const settle = (code: number | null, signal: NodeJS.Signals | null) => {
				if (settled) return;
				settled = true;
				this.stopNameWatch();
				if (this.deadline) clearTimeout(this.deadline);
				this.deadline = undefined;
				this.heartbeatAt = undefined;
				if (options.reapGroup) killGroup(this.pid);
				// In PTY mode, runnerPid === this.pid may still be finishing its socket.end() when
				// reporting exit; don't flag the runner itself as a lingering process group.
				const leftRunning = !this.pty && !this.killed && !options.reapGroup && groupAlive(this.pid);
				if (leftRunning) registry.lingeringGroups.add(this.pid);
				const status: JobStatus = { code, signal, timedOut: this.timedOut, leftRunning };
				this.status = status;
				this.control.socket.unref();
				resolve(status);
				registry.onChange();
			};

			control.onMessage((msg) => {
				if (msg.type !== "exit") return;
				const code = typeof msg.code === "number" ? msg.code : null;
				const signal = typeof msg.signal === "string" ? (msg.signal as NodeJS.Signals) : null;
				settle(code, signal);
			});

			control.onClose(() => {
				// Runner died or tmux window was killed externally before reporting an exit event.
				if (settled) return;
				settle(null, this.killed ? "SIGKILL" : "SIGHUP");
			});
		});
	}

	private armDeadline(): void {
		if (this.deadlineAt === undefined || this.status !== undefined) return;
		const remaining = this.deadlineAt - Date.now();
		if (remaining <= 0) {
			this.timedOut = true;
			this.kill();
			return;
		}
		this.deadline = setTimeout(() => this.armDeadline(), Math.min(remaining, MAX_TIMEOUT_MS));
		this.deadline.unref();
	}

	get stdoutPath(): string {
		return join(this.dir, "stdout");
	}

	get stderrPath(): string {
		return join(this.dir, "stderr");
	}

	get statusPath(): string {
		return join(this.dir, "status");
	}

	get pgidPath(): string {
		return join(this.dir, "pgid");
	}

	get commandPath(): string {
		return join(this.dir, "command");
	}

	get startedPath(): string {
		return join(this.dir, "started");
	}

	get namePath(): string {
		return join(this.dir, "name");
	}

	get tmuxPath(): string {
		return join(this.dir, "tmux");
	}

	get running(): boolean {
		return this.status === undefined;
	}

	/** Watch `<dir>/name` so child processes (e.g. a subagent calling `agent_rename`) keep job & tmux names in sync. */
	startNameWatch(): void {
		if (this.nameWatcher || !this.running) return;
		try {
			this.nameWatcher = watch(this.dir, (_eventType, filename) => {
				if (filename && filename !== "name") return;
				this.syncNameFromFile();
			});
			this.nameWatcher.on("error", () => {});
			this.nameWatcher.unref();
		} catch {
			// Best-effort watch.
		}
	}

	stopNameWatch(): void {
		if (!this.nameWatcher) return;
		try {
			this.nameWatcher.close();
		} catch {}
		this.nameWatcher = undefined;
	}

	syncNameFromFile(): void {
		try {
			const raw = readFileSync(this.namePath, "utf8");
			const next = sanitizeJobName(raw);
			if (!next || next === this.name) return;
			this.name = next;
			this.nameVersion++;
			renameTmuxWindowSync(this.tmuxWindowId, next, this.tmuxSocket);
			registry.onChange();
		} catch {
			// File may be mid-replace or removed.
		}
	}

	/** Update both `job.name` and its tmux window name so they stay strictly identical. */
	rename(rawName: string): string {
		const sanitized = sanitizeJobName(rawName);
		if (!sanitized) throw new Error("Job name cannot be empty.");
		this.name = sanitized;
		this.nameVersion++;
		registry.files.add(this.namePath);
		const tmpPath = `${this.namePath}.tmp.${process.pid}`;
		try {
			writeFileSync(tmpPath, `${sanitized}\n`, { mode: 0o600 });
			renameSync(tmpPath, this.namePath);
		} catch {
			try {
				rmSync(tmpPath, { force: true });
			} catch {}
		}
		renameTmuxWindowSync(this.tmuxWindowId, sanitized, this.tmuxSocket);
		registry.onChange();
		return sanitized;
	}

	signal(signal: NodeJS.Signals): void {
		killGroup(this.pid, signal);
	}

	kill(): void {
		this.killed = true;
		killGroup(this.pid, "SIGKILL");
	}

	/** Stop tying the job to its caller and record its status in `<id>/status` when it ends. */
	detach(): void {
		this.control.socket.unref();
		registry.files.add(this.statusPath);
		void this.done.then((status) => {
			let text = describeStatus(status);
			if (status.timedOut) text += " (timed out)";
			if (status.leftRunning) text += `\n${describeLeftRunning(this.pid)}`;
			try {
				writeFileSync(this.statusPath, `${text}\n`);
			} catch {
				// Files already removed at pi exit.
			}
		});
	}

	/** Keep the process alive until this job exits; the counterpart to detach()'s unref. */
	keepAlive(): void {
		this.control.socket.ref();
	}

	/** Arm the first liveness heartbeat relative to job start, so an older job is reported sooner. */
	scheduleHeartbeat(baseSeconds: number): void {
		if (baseSeconds <= 0) return;
		this.heartbeatSeconds = baseSeconds;
		this.heartbeatAt = this.startedAt + baseSeconds * 1000;
	}

	/** Whether a liveness heartbeat is scheduled and due at `now`. */
	heartbeatDue(now: number): boolean {
		return this.heartbeatAt !== undefined && this.heartbeatAt <= now;
	}

	/** Advance the backoff after a delivered heartbeat, anchoring the next due time at `now`. */
	advanceHeartbeat(now: number, capSeconds: number): void {
		this.heartbeatSeconds = Math.min(this.heartbeatSeconds * 2, capSeconds);
		this.heartbeatAt = now + this.heartbeatSeconds * 1000;
	}
}

export interface StartJobOptions {
	command: string;
	cwd: string;
	/** Shell to run the command with. Resolved from pi when omitted. */
	shell?: ShellConfig;
	env?: NodeJS.ProcessEnv;
	name?: string;
	sessionId?: string;
	timeoutSeconds?: number;
	/** Kill the job's process group when its shell exits. */
	reapGroup?: boolean;
	/** Give the command the tmux pane's native PTY (for interactive TUI apps like `pi`). */
	pty?: boolean;
}

async function resolveShell(): Promise<ShellConfig> {
	const { getShellConfig } = await import("@earendil-works/pi-coding-agent");
	return getShellConfig();
}

export async function startJob(options: StartJobOptions): Promise<Job> {
	const shell = options.shell ?? (await resolveShell());
	const root = rootDir();
	ensurePrivateDir(root);
	const id = randomBytes(6).toString("hex");
	const dir = join(root, id);
	ensurePrivateDir(dir);
	const stdoutPath = join(dir, "stdout");
	const stderrPath = join(dir, "stderr");

	// Pre-create log files so callers (like job_watch) can inspect them immediately.
	registry.files.add(stdoutPath);
	registry.files.add(stderrPath);
	closeSync(openSync(stdoutPath, "w", 0o600));
	closeSync(openSync(stderrPath, "w", 0o600));

	const explicitSanitized = options.name ? sanitizeJobName(options.name) : undefined;
	const initialName = explicitSanitized ?? id.slice(0, 8);
	const explicitName = explicitSanitized !== undefined;
	const pty = options.pty === true;

	const controlServer = await startControlServer(dir);
	let opened: { session: TmuxSessionInfo; windowId: string } | undefined;

	try {
		const childEnv: NodeJS.ProcessEnv = {
			...(options.env ?? process.env),
			PI_JOB_ID: id,
			PI_JOB_DIR: dir,
		};
		const runnerReady = controlServer.waitForRunner({
			id,
			name: initialName,
			command: options.command,
			cwd: options.cwd,
			shell,
			env: childEnv,
			stdoutPath,
			stderrPath,
			reapGroup: options.reapGroup ?? false,
			pty,
		});

		opened = await openTmuxWindow({
			windowName: initialName,
			cwd: options.cwd,
			endpoint: controlServer.endpoint,
		});

		const { pid, control } = await runnerReady;

		const job = new Job(control, {
			id,
			pid,
			command: options.command,
			name: initialName,
			explicitName,
			pty,
			dir,
			tmuxSession: opened.session.sessionName,
			tmuxWindowId: opened.windowId,
			tmuxSocket: opened.session.socket,
			sessionId: options.sessionId,
			timeoutSeconds: options.timeoutSeconds,
			reapGroup: options.reapGroup,
		});

		registry.files.add(job.pgidPath);
		registry.files.add(job.commandPath);
		registry.files.add(job.startedPath);
		registry.files.add(job.namePath);
		registry.files.add(job.tmuxPath);
		try {
			writeFileSync(job.pgidPath, `${job.pid}\n`);
			writeFileSync(job.commandPath, `${options.command}\n`);
			writeFileSync(job.startedPath, `${new Date(job.startedAt).toISOString()}\n`);
			writeFileSync(job.namePath, `${job.name}\n`);
			writeFileSync(job.tmuxPath, `${job.tmuxSession}\t${job.tmuxWindowId}\n`);
		} catch {
			// The job still runs; only companion files failed.
		}
		job.startNameWatch();

		registry.jobs.set(id, job);
		pruneJobs();
		registry.onChange();
		return job;
	} catch (error) {
		controlServer.abort();
		if (opened) killTmuxWindowSync(opened.windowId, opened.session.socket);
		removeFile(stdoutPath);
		removeFile(stderrPath);
		try {
			rmdirSync(dir);
		} catch {
			// Directory already gone or not empty.
		}
		throw error;
	}
}

function pruneJobs(): void {
	if (registry.jobs.size <= MAX_RETAINED_JOBS) return;
	for (const [id, job] of registry.jobs) {
		if (registry.jobs.size <= MAX_RETAINED_JOBS) break;
		if (!job.running) {
			killTmuxWindowSync(job.tmuxWindowId, job.tmuxSocket);
			registry.jobs.delete(id);
		}
	}
}

export function getJob(id: string): Job | undefined {
	return registry.jobs.get(id);
}

/** Live and recently finished jobs, newest first. */
export function listJobs(): Job[] {
	return [...registry.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
}

/** Forward bytes appended to `path`, starting at `startOffset`, into `onData` until stopped. */
export function tailFile(
	path: string,
	onData: (data: Buffer) => void,
	pollMs = 100,
	startOffset = 0,
): { stop(): void } {
	const fd = openSync(path, "r");
	const buffer = Buffer.alloc(64 * 1024);
	let offset = startOffset;
	const drain = () => {
		for (;;) {
			const n = readSync(fd, buffer, 0, buffer.length, offset);
			if (n <= 0) return;
			offset += n;
			onData(Buffer.from(buffer.subarray(0, n)));
		}
	};
	const timer = setInterval(drain, pollMs);
	timer.unref();
	return {
		stop() {
			clearInterval(timer);
			drain();
			closeSync(fd);
		},
	};
}

/** Last `lines` lines of `path`, reading at most `maxBytes` from the end. */
export function readTail(path: string, lines: number, maxBytes = 64 * 1024): string {
	try {
		const size = statSync(path).size;
		const start = Math.max(0, size - maxBytes);
		const fd = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(size - start);
			if (buffer.length > 0) readSync(fd, buffer, 0, buffer.length, start);
			let text = buffer.toString("utf8");
			if (start > 0) text = text.replace(/^[^\n]*\n?/, "");
			const all = text.split("\n");
			if (all[all.length - 1] === "") all.pop();
			return all.slice(-lines).join("\n");
		} finally {
			closeSync(fd);
		}
	} catch {
		return "";
	}
}

/**
 * Watch seed: the last `lines` complete lines of `path`, any trailing partial line, and the byte
 * offset a follower resumes from. Reads [size-maxBytes, size) and resumes at `size`, so the partial
 * is held rather than lost and no byte is read twice.
 */
export function readTailSeed(
	path: string,
	lines: number,
	maxBytes = 64 * 1024,
): { seedLines: string[]; partial: string; offset: number } {
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		return { seedLines: [], partial: "", offset: 0 };
	}
	const start = Math.max(0, size - maxBytes);
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(size - start);
		if (buffer.length > 0) readSync(fd, buffer, 0, buffer.length, start);
		let text = buffer.toString("utf8");
		if (start > 0) text = text.replace(/^[^\n]*\n?/, "");
		const complete = text.split("\n");
		const partial = complete.pop() ?? "";
		return { seedLines: complete.slice(-lines), partial, offset: size };
	} finally {
		closeSync(fd);
	}
}
