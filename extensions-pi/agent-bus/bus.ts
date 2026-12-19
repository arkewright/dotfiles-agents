/**
 * Zero-daemon local maildir bus for cross-agent communication.
 *
 * Layout under `$XDG_RUNTIME_DIR/pi-agent-bus/<bus>/` (or `$TMPDIR/pi-agent-bus-<uid>/<bus>/`):
 *   peers/<encoded-name>.json   atomic O_CREAT|O_EXCL peer registration
 *   inbox/<encoded-name>/       atomic write-tmp + rename FIFO message queue
 *
 * Peer names may contain `~` and `/` (for example `~/dev/agent-skills`, `~`, or `/`). Filenames
 * are percent-encoded (`encodePeerKey`) so every name maps to a single flat path component with no
 * directory traversal risk. Dead peers (`kill(pid, 0)` -> `ESRCH`) are reaped automatically.
 *
 * Dependency-free on purpose so unit tests run directly with `node --test`.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	type FSWatcher,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	watch,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const DEFAULT_BUS_NAME = "default";
export const AGENT_BUS_FLAG = "agent-bus";
export const AGENT_NAME_FLAG = "agent-name";
export const AGENT_BUS_ENV = "PI_AGENT_BUS";
export const AGENT_NAME_ENV = "PI_AGENT_NAME";
export const AGENT_PARENT_ENV = "PI_AGENT_PARENT";

const DEFAULT_RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
const POLL_INTERVAL_MS = 1_000;
const MAX_SUFFIX_ATTEMPTS = 999;
const MAX_KEY_BYTES = 220;

export type PeerStatus = "idle" | "busy" | "compacting";

export interface PeerRecord {
	name: string;
	bus: string;
	pid: number;
	cwd: string;
	displayCwd: string;
	status: PeerStatus;
	startedAt: number;
	updatedAt: number;
	sessionId?: string;
	sessionName?: string;
	model?: string;
	parent?: string;
}

export interface MailMessage {
	id: string;
	seq: number;
	bus: string;
	from: string;
	to: string;
	broadcast: boolean;
	message: string;
	timestamp: number;
}

export interface SendMailResult {
	delivered: string[];
	compacting: string[];
	id: string;
}

export interface BusRootOptions {
	rootDir?: string;
}

/** Root directory for all agent buses: `$XDG_RUNTIME_DIR/pi-agent-bus`, else `$TMPDIR/pi-agent-bus-<uid>`. */
export function busRootDir(override?: string): string {
	if (override) return override;
	const runtime = process.env.XDG_RUNTIME_DIR;
	if (runtime && isAbsolute(runtime)) return join(runtime, "pi-agent-bus");
	return join(tmpdir(), `pi-agent-bus-${process.getuid?.() ?? "user"}`);
}

/** Create `path` owner-only (`0700`); reject symlinks or foreign owners. */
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

export function isValidBusName(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.length > 0 &&
		name.length <= 64 &&
		name !== "." &&
		name !== ".." &&
		/^[A-Za-z0-9._-]+$/.test(name)
	);
}

export function isValidAgentName(name: unknown): name is string {
	if (typeof name !== "string" || name.length === 0 || name.length > 256) return false;
	if (name === "*" || name.trim() !== name) return false;
	return !/[\r\n\t\0\s]/.test(name);
}

/**
 * Format `cwd` using `~` for paths inside `home`, keeping `/` as `/` and outside paths verbatim.
 * Matches Pi's footer cwd convention; replaces embedded whitespace with `_` for command safety.
 */
export function formatHomePath(cwd: string, home: string | undefined = homedir()): string {
	const resolvedCwd = resolve(cwd);
	if (resolvedCwd === "/") return "/";
	let formatted = resolvedCwd;
	if (home) {
		const resolvedHome = resolve(home);
		const rel = relative(resolvedHome, resolvedCwd);
		const insideHome =
			rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
		if (insideHome) {
			formatted = rel === "" ? "~" : `~/${rel.split(sep).join("/")}`;
		}
	}
	return formatted.replace(/\s+/g, "_");
}

/** Encode an arbitrary agent name into a single flat, traversal-proof filename component. */
export function encodePeerKey(name: string): string {
	let encoded = encodeURIComponent(name);
	if (encoded === ".") encoded = "%2E";
	else if (encoded === "..") encoded = "%2E%2E";
	if (Buffer.byteLength(encoded, "utf8") <= MAX_KEY_BYTES) return encoded;
	const hash = createHash("sha256").update(name).digest("hex").slice(0, 16);
	let prefix = encoded.slice(0, MAX_KEY_BYTES - 17);
	// Avoid splitting a %XX escape sequence at the cut boundary.
	prefix = prefix.replace(/%[0-9A-Fa-f]?$/, "");
	return `${prefix}-${hash}`;
}

export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function busPaths(root: string, bus: string) {
	const dir = join(root, bus);
	return {
		root,
		dir,
		peersDir: join(dir, "peers"),
		inboxRoot: join(dir, "inbox"),
	};
}

function readPeerFile(path: string): PeerRecord | undefined {
	try {
		const raw = readFileSync(path, "utf8");
		const data = JSON.parse(raw) as Partial<PeerRecord>;
		if (typeof data.name !== "string" || typeof data.pid !== "number" || typeof data.bus !== "string") {
			return undefined;
		}
		return data as PeerRecord;
	} catch {
		return undefined;
	}
}

function writeJsonAtomic(path: string, data: unknown): void {
	const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	try {
		writeFileSync(tmp, `${JSON.stringify(data)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort temp cleanup.
		}
		throw error;
	}
}

function tryRmdir(path: string): void {
	try {
		rmdirSync(path);
	} catch {
		// Still non-empty or already removed.
	}
}

function reapDeadPeer(peerPath: string, inboxDir: string): void {
	try {
		rmSync(peerPath, { force: true });
	} catch {
		// Already gone.
	}
	try {
		rmSync(inboxDir, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup of dead peer inbox.
	}
}

/** List all live peers on `bus`, reaping stale peer files whose PIDs have exited. */
export function listLivePeers(bus: string, options?: BusRootOptions & { isAlive?: (pid: number) => boolean }): PeerRecord[] {
	const alive = options?.isAlive ?? pidAlive;
	const paths = busPaths(busRootDir(options?.rootDir), bus);
	let entries: string[];
	try {
		entries = readdirSync(paths.peersDir);
	} catch {
		return [];
	}

	const peers: PeerRecord[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
		const fullPath = join(paths.peersDir, entry);
		const key = entry.slice(0, -".json".length);
		const record = readPeerFile(fullPath);
		if (!record) {
			// Corrupt or half-removed file; clean up if empty/unparseable.
			try {
				rmSync(fullPath, { force: true });
			} catch {
				// Ignore races.
			}
			continue;
		}
		if (!alive(record.pid)) {
			reapDeadPeer(fullPath, join(paths.inboxRoot, key));
			continue;
		}
		peers.push(record);
	}
	return peers.sort((a, b) => a.startedAt - b.startedAt || a.name.localeCompare(b.name));
}

function readRateLimit(): number {
	const raw = process.env.PI_AGENT_BUS_RATE_LIMIT;
	if (raw === undefined || raw === "") return DEFAULT_RATE_LIMIT;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_RATE_LIMIT;
}

export interface AgentBusClientOptions {
	bus?: string;
	requestedName?: string;
	allowSuffix?: boolean;
	cwd: string;
	home?: string;
	rootDir?: string;
	pid?: number;
	parent?: string;
	sessionId?: string;
	sessionName?: string;
	model?: string;
	pollIntervalMs?: number;
	rateLimit?: number;
	isAlive?: (pid: number) => boolean;
	onMail?: (mail: MailMessage) => void;
}

/**
 * Per-process agent bus membership: owns one claimed peer name, watches its maildir inbox,
 * respects pause gates (compaction / tree navigation / reload / shutdown), and enforces per-pair
 * send rate limits.
 */
export class AgentBusClient {
	readonly rootDir: string;
	readonly pid: number;
	readonly home: string;
	private _bus: string;
	private _name: string;
	private _peerPath: string;
	private _inboxDir: string;
	private _record: PeerRecord;
	private _closed = false;
	private watcher: FSWatcher | undefined;
	private pollTimer: NodeJS.Timeout | undefined;
	private drainTimer: NodeJS.Timeout | undefined;
	private readonly pausedReasons = new Set<string>();
	private readonly sendHistory = new Map<string, number[]>();
	private readonly pollIntervalMs: number;
	private readonly rateLimit: number;
	private readonly isAlive: (pid: number) => boolean;
	private seq = 0;
	onMail: (mail: MailMessage) => void;

	constructor(options: AgentBusClientOptions) {
		this.rootDir = busRootDir(options.rootDir);
		this.pid = options.pid ?? process.pid;
		this.home = options.home ?? homedir();
		this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
		this.rateLimit = options.rateLimit ?? readRateLimit();
		this.isAlive = options.isAlive ?? pidAlive;
		this.onMail = options.onMail ?? (() => {});

		const bus = options.bus ?? DEFAULT_BUS_NAME;
		if (!isValidBusName(bus)) {
			throw new Error(`Invalid agent bus name ${JSON.stringify(bus)}; use [A-Za-z0-9._-]+`);
		}
		const baseName = options.requestedName ?? formatHomePath(options.cwd, this.home);
		if (!isValidAgentName(baseName)) {
			throw new Error(`Invalid agent name ${JSON.stringify(baseName)}`);
		}

		const now = Date.now();
		const meta: Omit<PeerRecord, "name" | "bus"> = {
			pid: this.pid,
			cwd: resolve(options.cwd),
			displayCwd: formatHomePath(options.cwd, this.home),
			status: "idle",
			startedAt: now,
			updatedAt: now,
			...(options.sessionId ? { sessionId: options.sessionId } : {}),
			...(options.sessionName ? { sessionName: options.sessionName } : {}),
			...(options.model ? { model: options.model } : {}),
			...(options.parent ? { parent: options.parent } : {}),
		};
		const claimed = this.claim(bus, baseName, meta, options.allowSuffix ?? true);
		this._bus = bus;
		this._name = claimed.record.name;
		this._peerPath = claimed.peerPath;
		this._inboxDir = claimed.inboxDir;
		this._record = claimed.record;
		this.startWatching();
	}

	get bus(): string {
		return this._bus;
	}

	get name(): string {
		return this._name;
	}

	get inboxDir(): string {
		return this._inboxDir;
	}

	get record(): Readonly<PeerRecord> {
		return this._record;
	}

	get closed(): boolean {
		return this._closed;
	}

	get paused(): boolean {
		return this.pausedReasons.size > 0;
	}

	private claim(
		bus: string,
		baseName: string,
		meta: Omit<PeerRecord, "name" | "bus">,
		allowSuffix: boolean,
	): { record: PeerRecord; peerPath: string; inboxDir: string } {
		const paths = busPaths(this.rootDir, bus);
		ensurePrivateDir(paths.root);
		ensurePrivateDir(paths.dir);
		ensurePrivateDir(paths.peersDir);
		ensurePrivateDir(paths.inboxRoot);

		const maxAttempts = allowSuffix ? MAX_SUFFIX_ATTEMPTS : 1;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const candidate = attempt === 1 ? baseName : `${baseName}#${attempt}`;
			const key = encodePeerKey(candidate);
			const peerPath = join(paths.peersDir, `${key}.json`);
			const inboxDir = join(paths.inboxRoot, key);

			for (let retry = 0; retry < 2; retry++) {
				let fd: number | undefined;
				try {
					fd = openSync(peerPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
					const record: PeerRecord = { ...meta, name: candidate, bus };
					writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
					closeSync(fd);
					fd = undefined;
					ensurePrivateDir(inboxDir);
					return { record, peerPath, inboxDir };
				} catch (error) {
					if (fd !== undefined) {
						try {
							closeSync(fd);
						} catch {
							// Ignore close failure.
						}
					}
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					const existing = readPeerFile(peerPath);
					if (!existing || !this.isAlive(existing.pid)) {
						reapDeadPeer(peerPath, inboxDir);
						continue;
					}
					if (!allowSuffix) {
						throw new Error(`Agent name ${JSON.stringify(candidate)} is already in use by PID ${existing.pid}`);
					}
					break;
				}
			}
		}
		throw new Error(`Could not claim a unique agent name based on ${JSON.stringify(baseName)}`);
	}

	private startWatching(): void {
		this.stopWatching();
		if (this._closed) return;
		ensurePrivateDir(this._inboxDir);
		try {
			this.watcher = watch(this._inboxDir, () => {
				this.drain();
			});
			this.watcher.on("error", () => {
				// Fallback polling continues if fs.watch errors.
			});
			this.watcher.unref();
		} catch {
			// Fallback polling covers environments where fs.watch is unavailable.
		}
		this.pollTimer = setInterval(() => this.drain(), this.pollIntervalMs);
		this.pollTimer.unref();
	}

	private stopWatching(): void {
		if (this.watcher) {
			try {
				this.watcher.close();
			} catch {
				// Ignore close errors.
			}
			this.watcher = undefined;
		}
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		if (this.drainTimer) {
			clearTimeout(this.drainTimer);
			this.drainTimer = undefined;
		}
	}

	/** Update peer status / metadata on disk. */
	updateMeta(patch: Partial<Pick<PeerRecord, "status" | "sessionId" | "sessionName" | "model" | "cwd">>): void {
		if (this._closed) return;
		const nextCwd = patch.cwd !== undefined ? resolve(patch.cwd) : this._record.cwd;
		this._record = {
			...this._record,
			...patch,
			cwd: nextCwd,
			displayCwd: formatHomePath(nextCwd, this.home),
			updatedAt: Date.now(),
		};
		try {
			writeJsonAtomic(this._peerPath, this._record);
		} catch {
			// Ignore transient write errors if shutting down.
		}
	}

	/** Pause inbox delivery for a reason (e.g. "compacting", "tree", "reloading", "shutting-down"). */
	pause(reason: string): void {
		this.pausedReasons.add(reason);
		if (this.drainTimer) {
			clearTimeout(this.drainTimer);
			this.drainTimer = undefined;
		}
	}

	/** Clear a pause reason; once all reasons clear, drain pending inbox messages (optionally after a short delay). */
	resume(reason: string, delayMs = 0): void {
		this.pausedReasons.delete(reason);
		if (this._closed || this.pausedReasons.size > 0) return;
		if (delayMs <= 0) {
			this.drain();
			return;
		}
		if (this.drainTimer) clearTimeout(this.drainTimer);
		this.drainTimer = setTimeout(() => {
			this.drainTimer = undefined;
			this.drain();
		}, delayMs);
		this.drainTimer.unref();
	}

	/** Deliver all queued inbox files in FIFO order unless paused or closed. */
	drain(): number {
		if (this._closed || this.pausedReasons.size > 0) return 0;
		let files: string[];
		try {
			files = readdirSync(this._inboxDir)
				.filter((name) => name.endsWith(".json") && !name.startsWith("."))
				.sort();
		} catch {
			return 0;
		}

		let delivered = 0;
		for (const file of files) {
			if (this._closed || this.pausedReasons.size > 0) break;
			const src = join(this._inboxDir, file);
			const processing = join(this._inboxDir, `.proc.${this.pid}.${file}`);
			try {
				renameSync(src, processing);
			} catch {
				continue; // Already claimed or gone.
			}

			let mail: MailMessage;
			try {
				mail = JSON.parse(readFileSync(processing, "utf8")) as MailMessage;
			} catch {
				rmSync(processing, { force: true });
				continue;
			}

			try {
				this.onMail(mail);
				rmSync(processing, { force: true });
				delivered++;
			} catch {
				// Restore unread file so a reloaded runtime can deliver it without loss.
				try {
					renameSync(processing, src);
				} catch {
					rmSync(processing, { force: true });
				}
				break;
			}
		}
		return delivered;
	}

	listPeers(): PeerRecord[] {
		return listLivePeers(this._bus, { rootDir: this.rootDir, isAlive: this.isAlive });
	}

	private checkRateLimit(targetName: string): void {
		if (this.rateLimit <= 0) return;
		const key = `${this._bus}\0${targetName}`;
		const now = Date.now();
		const timestamps = this.sendHistory.get(key) ?? [];
		while (timestamps.length > 0 && now - timestamps[0]! > RATE_WINDOW_MS) {
			timestamps.shift();
		}
		if (timestamps.length >= this.rateLimit) {
			throw new Error(
				`Rate limit exceeded for ${JSON.stringify(targetName)} (max ${this.rateLimit} messages per ${RATE_WINDOW_MS / 1000}s). Pause to avoid message loops.`,
			);
		}
		timestamps.push(now);
		this.sendHistory.set(key, timestamps);
	}

	/** Atomically deliver a message to one named peer or broadcast to `"*"`. */
	send(to: string, message: string): SendMailResult {
		if (this._closed) throw new Error("Agent bus client is closed.");
		const targetArg = to.trim();
		if (!targetArg) throw new Error("Target agent name is required.");
		if (!message || message.trim().length === 0) throw new Error("Message cannot be empty.");
		if (targetArg === this._name) throw new Error("Cannot send a message to yourself.");

		const peers = this.listPeers();
		const broadcast = targetArg === "*";
		let targets: PeerRecord[];
		if (broadcast) {
			targets = peers.filter((peer) => peer.name !== this._name);
			if (targets.length === 0) {
				return { delivered: [], compacting: [], id: "" };
			}
		} else {
			const target = peers.find((peer) => peer.name === targetArg);
			if (!target) {
				const others = peers.filter((peer) => peer.name !== this._name).map((peer) => peer.name);
				const hint = others.length > 0 ? ` Online peers: ${others.join(", ")}.` : " No other agents are online on this bus.";
				throw new Error(`No live agent named ${JSON.stringify(targetArg)} on bus ${JSON.stringify(this._bus)}.${hint}`);
			}
			targets = [target];
		}

		for (const target of targets) this.checkRateLimit(target.name);

		const paths = busPaths(this.rootDir, this._bus);
		const timestamp = Date.now();
		const id = randomBytes(6).toString("hex");
		const seq = ++this.seq;
		const delivered: string[] = [];
		const compacting: string[] = [];

		for (const target of targets) {
			const targetInbox = join(paths.inboxRoot, encodePeerKey(target.name));
			ensurePrivateDir(targetInbox);
			const payload: MailMessage = {
				id,
				seq,
				bus: this._bus,
				from: this._name,
				to: target.name,
				broadcast,
				message,
				timestamp,
			};
			const fileName = `${String(timestamp).padStart(15, "0")}-${String(seq).padStart(6, "0")}-${id}.json`;
			const tmp = join(targetInbox, `.tmp.${this.pid}.${id}`);
			const dest = join(targetInbox, fileName);
			try {
				writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
				renameSync(tmp, dest);
			} catch (error) {
				try {
					rmSync(tmp, { force: true });
				} catch {
					// Ignore temp cleanup error.
				}
				throw error;
			}
			delivered.push(target.name);
			if (target.status === "compacting") compacting.push(target.name);
		}
		return { delivered, compacting, id };
	}

	/** Atomically rename this agent on the current bus, migrating any unread inbox messages. */
	rename(newName: string): string {
		if (this._closed) throw new Error("Agent bus client is closed.");
		if (!isValidAgentName(newName)) {
			throw new Error(`Invalid agent name ${JSON.stringify(newName)} (no spaces, empty strings, or "*")`);
		}
		if (newName === this._name) return this._name;

		const { name: _oldName, bus: _oldBus, ...meta } = this._record;
		const claimed = this.claim(this._bus, newName, { ...meta, updatedAt: Date.now() }, false);
		const oldPeerPath = this._peerPath;
		const oldInboxDir = this._inboxDir;

		// Migrate any unread mail files to the new inbox before switching watchers.
		try {
			for (const file of readdirSync(oldInboxDir)) {
				if (file.startsWith(".")) continue;
				try {
					renameSync(join(oldInboxDir, file), join(claimed.inboxDir, file));
				} catch {
					// Ignore races.
				}
			}
		} catch {
			// Old inbox missing or empty.
		}

		this._name = claimed.record.name;
		this._peerPath = claimed.peerPath;
		this._inboxDir = claimed.inboxDir;
		this._record = claimed.record;
		this.startWatching();
		rmSync(oldPeerPath, { force: true });
		tryRmdir(oldInboxDir);
		this.drain();
		return this._name;
	}

	/** Move this agent to a different bus room (with automatic `#N` suffix on collision). */
	switchBus(newBus: string, preferredName?: string): { bus: string; name: string } {
		if (this._closed) throw new Error("Agent bus client is closed.");
		if (!isValidBusName(newBus)) {
			throw new Error(`Invalid agent bus name ${JSON.stringify(newBus)}; use [A-Za-z0-9._-]+`);
		}
		if (newBus === this._bus && (!preferredName || preferredName === this._name)) {
			return { bus: this._bus, name: this._name };
		}

		const targetBase = preferredName ?? this._name.replace(/#\d+$/, "");
		if (!isValidAgentName(targetBase)) {
			throw new Error(`Invalid agent name ${JSON.stringify(targetBase)}`);
		}
		const { name: _oldName, bus: _oldBus, ...meta } = this._record;
		const claimed = this.claim(newBus, targetBase, { ...meta, updatedAt: Date.now() }, true);

		const oldPaths = busPaths(this.rootDir, this._bus);
		const oldPeerPath = this._peerPath;
		const oldInboxDir = this._inboxDir;

		this._bus = newBus;
		this._name = claimed.record.name;
		this._peerPath = claimed.peerPath;
		this._inboxDir = claimed.inboxDir;
		this._record = claimed.record;
		this.startWatching();

		rmSync(oldPeerPath, { force: true });
		tryRmdir(oldInboxDir);
		tryRmdir(oldPaths.peersDir);
		tryRmdir(oldPaths.inboxRoot);
		tryRmdir(oldPaths.dir);
		this.drain();
		return { bus: this._bus, name: this._name };
	}

	/** Synchronously unregister from the bus and remove owned peer registration (safe in `process.once("exit")`). */
	close(): void {
		if (this._closed) return;
		this._closed = true;
		this.stopWatching();
		const paths = busPaths(this.rootDir, this._bus);
		const existing = readPeerFile(this._peerPath);
		if (!existing || existing.pid === this.pid) {
			rmSync(this._peerPath, { force: true });
			try {
				rmSync(this._inboxDir, { recursive: true, force: true });
			} catch {
				// Best-effort inbox cleanup.
			}
		}
		tryRmdir(paths.peersDir);
		tryRmdir(paths.inboxRoot);
		tryRmdir(paths.dir);
		tryRmdir(paths.root);
	}
}
