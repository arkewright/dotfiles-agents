/**
 * Session-scoped analytical scratchpad. Exports PI_SCRATCHPAD_DIR without replacing shell tools,
 * so built-in bash and user ! commands inherit it. TMPDIR is deliberately left untouched, so child
 * tools keep normal temporary-file semantics (Chromium rejects a long TMPDIR: its process-singleton
 * socket path overflows the 108-byte sun_path limit).
 * Files survive shutdown/reload; this is a storage convention, not a sandbox.
 * Intended for the CLI's single active session, not concurrent SDK sessions in one process.
 */

import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const GUIDELINE =
	"Use this directory for temporary analytical scripts, probes, and intermediate results instead of ad-hoc /tmp paths. In bash, use \"$PI_SCRATCHPAD_DIR\" as a shortcut to this path. Use the absolute path with read/write/edit, which do not expand environment variables. Keep project changes and final deliverables in their intended locations.";

function checkDirectory(path: string, privateAccess: boolean): void {
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new Error(`Expected a directory, not a file or symlink: ${path}`);
	}
	if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & (privateAccess ? 0o077 : 0o002)) !== 0)) {
		throw new Error(`Scratchpad directory must be owned by you with ${privateAccess ? "0700" : "no world write"} permissions: ${path}`);
	}
	accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
}

function makeDirectory(path: string, privateAccess: boolean): void {
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	checkDirectory(path, privateAccess);
}

// Must match Pi's own session-id assertion (dist/core/session-manager.js assertValidSessionId):
// alphanumerics plus '-', '_', '.', starting and ending with an alphanumeric. No '/' can appear,
// so the id stays a single path component.
const VALID_SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function prepareScratchpad(sessionId: string): string {
	if (!VALID_SESSION_ID.test(sessionId)) {
		throw new Error("Invalid scratchpad session ID");
	}
	const configured = process.env.XDG_CACHE_HOME;
	const cacheHome = configured && isAbsolute(configured) ? configured : join(homedir(), ".cache");
	mkdirSync(cacheHome, { recursive: true, mode: 0o700 });
	// A cache-home symlink is legitimate; validate its target before creating app directories.
	const cache = realpathSync(cacheHome);
	checkDirectory(cache, false);
	const app = join(cache, "pi");
	const root = join(app, "scratchpad");
	const path = join(root, sessionId);
	makeDirectory(app, false);
	makeDirectory(root, true);
	makeDirectory(path, true);
	return path;
}

interface ScratchpadOwner {
	id: symbol;
	sessionManager: unknown;
	isAlive: () => boolean;
}

function getScratchpadOwners(): Map<string, ScratchpadOwner> {
	return ((globalThis as { __piScratchpadOwners?: Map<string, ScratchpadOwner> }).__piScratchpadOwners ??= new Map());
}

function isContextAlive(ctx: ExtensionContext | undefined): boolean {
	if (!ctx) return false;
	try {
		void ctx.hasUI;
		return true;
	} catch {
		return false;
	}
}

export default function scratchpadExtension(pi: ExtensionAPI): void {
	const instanceId = Symbol("scratchpad-instance");
	const owners = getScratchpadOwners();
	let activeCtx: ExtensionContext | undefined;
	let ownedSessionId: string | undefined;
	let active: { path: string; previous: string | undefined; ownedEnv: boolean } | undefined;
	let failure: string | undefined = "Scratchpad session has not started";

	function release(): void {
		if (ownedSessionId && owners.get(ownedSessionId)?.id === instanceId) {
			owners.delete(ownedSessionId);
		}
		ownedSessionId = undefined;
		if (active?.ownedEnv && process.env.PI_SCRATCHPAD_DIR === active.path) {
			if (active.previous === undefined) delete process.env.PI_SCRATCHPAD_DIR;
			else process.env.PI_SCRATCHPAD_DIR = active.previous;
		}
		active = undefined;
		activeCtx = undefined;
	}

	pi.on("session_start", (_event, ctx) => {
		release();
		activeCtx = ctx;
		try {
			const sessionId = ctx.sessionManager.getSessionId();
			const path = prepareScratchpad(sessionId);
			const existingOwner = owners.get(path);
			const isPersistedFn = (ctx.sessionManager as { isPersisted?: () => boolean }).isPersisted;
			const isInMemorySideSession =
				ctx.mode === "print" &&
				typeof isPersistedFn === "function" &&
				isPersistedFn.call(ctx.sessionManager) === false;
			const isSecondaryInProcess =
				isInMemorySideSession &&
				existingOwner !== undefined &&
				existingOwner.id !== instanceId &&
				existingOwner.sessionManager !== ctx.sessionManager &&
				existingOwner.isAlive();
			if (isSecondaryInProcess) {
				// Secondary side session (such as /btw) shares mainSessionId: keep the system prompt
				// guideline identical without mutating global `process.env.PI_SCRATCHPAD_DIR`.
				active = { path, previous: undefined, ownedEnv: false };
			} else {
				ownedSessionId = path;
				owners.set(path, {
					id: instanceId,
					sessionManager: ctx.sessionManager,
					isAlive: () => isContextAlive(activeCtx),
				});
				active = { path, previous: process.env.PI_SCRATCHPAD_DIR, ownedEnv: true };
				process.env.PI_SCRATCHPAD_DIR = path;
			}
			failure = undefined;
		} catch (error) {
			failure = `Scratchpad disabled: ${error instanceof Error ? error.message : String(error)}`;
			if (ctx.hasUI) ctx.ui.notify(failure, "warning");
		}
	});

	pi.on("before_agent_start", (event) => {
		if (failure || !active) return;
		const guideline = `Session scratchpad: ${JSON.stringify(active.path)}. ${GUIDELINE}`;
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (!guidelines.includes(guideline)) guidelines.push(guideline);
	});

	pi.on("session_shutdown", () => {
		release();
		failure = "Scratchpad session has ended";
	});

	pi.registerCommand("scratchpad", {
		description: "Show the session scratchpad (PI_SCRATCHPAD_DIR)",
		handler: async (_args, ctx) => {
			const text = failure ?? `PI_SCRATCHPAD_DIR=${active!.path}`;
			if (ctx.hasUI) ctx.ui.notify(text, failure ? "warning" : "info");
			else console.log(text);
		},
	});
}
