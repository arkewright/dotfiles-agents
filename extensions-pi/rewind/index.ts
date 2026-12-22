/**
 * Rewind: per-prompt file checkpoints for pi.
 *
 * Captures the pre-image of every file pi's `edit`/`write` tools touch, keyed by
 * the user prompt that started the agent run. `/rewind` (or `Ctrl+Alt+R`) then
 * offers to restore code, conversation, or both.
 *
 * Conversation rewind stays exactly as pi's own `/tree` and `/fork`: this
 * extension never restores files unless you pick that action. It is an added
 * capability, not a replacement for those commands.
 *
 * Scope limits, shared with Claude Code's checkpoints: files changed by `bash`,
 * the user's editor, or tools other than `edit`/`write` are not captured.
 */

import { existsSync, openSync, readFileSync, readSync, closeSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	BlobStore,
	type Checkpoint,
	type CheckpointStat,
	type RestoreReport,
	type SnapshotFile,
	applyRestore,
	isRestorableFile,
	planRestore,
	sha256,
	summarizeCheckpoints,
	toWorkspaceRelative,
} from "./store.ts";
import { type MenuEntry, pickCheckpoint } from "./menu.ts";

const REWIND_ENTRY_TYPE = "rewind";
const DEFAULT_MAX_CHECKPOINTS = 100;
/** Pre-image bytes kept per session. */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** Files larger than this are not captured: a single huge file must not blow the budget. */
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
// Matches pi's own session-id assertion: alphanumerics plus '-', '_', '.', so the id is one path component.
const VALID_SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

const ACTIONS = [
	"Restore code and conversation",
	"Restore conversation only",
	"Restore code only",
	"Never mind",
] as const;

/** Longest user-prompt preview shown in the picker, in characters. */
const PROMPT_PREVIEW_MAX = 60;

interface Config {
	enabled: boolean;
	maxCheckpoints: number;
	maxBytes: number;
	maxFileBytes: number;
}

interface StagedCallCapture {
	relPath: string;
	snapshot: SnapshotFile;
	addedBytes: number;
}

interface OpenRun {
	files: Map<string, SnapshotFile>;
	/** Captures created on `tool_call` keyed by `toolCallId`, rolled back if blocked/aborted unchanged. */
	stagedByCallId: Map<string, StagedCallCapture>;
	/** Bytes stored for this run, so one prompt cannot exceed maxBytes on its own. */
	bytes: number;
}

function readSessionHeader(sessionFile: string): { id?: string; parentSession?: string } | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(sessionFile, "r");
		const buf = Buffer.alloc(4096);
		const bytes = readSync(fd, buf, 0, buf.length, 0);
		if (bytes <= 0) return undefined;
		const firstLine = buf.subarray(0, bytes).toString("utf8").split(/\r?\n/, 1)[0];
		if (!firstLine) return undefined;
		const parsed = JSON.parse(firstLine) as { type?: unknown; id?: unknown; parentSession?: unknown };
		if (parsed.type !== "session") return undefined;
		return {
			id: typeof parsed.id === "string" ? parsed.id : undefined,
			parentSession: typeof parsed.parentSession === "string" ? parsed.parentSession : undefined,
		};
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

function collectAncestorSessionIds(ctx: ExtensionContext): string[] {
	const getHeader = (ctx.sessionManager as { getHeader?: () => { parentSession?: string } | null | undefined }).getHeader;
	let parentFile = typeof getHeader === "function" ? getHeader.call(ctx.sessionManager)?.parentSession : undefined;
	const seenFiles = new Set<string>();
	const ids: string[] = [];
	while (parentFile && !seenFiles.has(parentFile) && ids.length < 16) {
		seenFiles.add(parentFile);
		const header = readSessionHeader(parentFile);
		if (header?.id && VALID_SESSION_ID.test(header.id)) {
			ids.push(header.id);
		}
		parentFile = header?.parentSession;
	}
	return ids;
}

/** Pi's agent directory, matching getAgentDir() from the package without a runtime import. */
function agentDir(): string {
	const fromEnv = process.env.PI_CODING_AGENT_DIR;
	if (fromEnv) return fromEnv.replace(/^~(?=$|[\\/])/, homedir());
	return join(homedir(), ".pi", "agent");
}

function positiveInt(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function loadConfig(): Config {
	try {
		const raw = JSON.parse(readFileSync(join(agentDir(), "rewind.json"), "utf8")) as Partial<Config>;
		return {
			enabled: raw.enabled !== false,
			maxCheckpoints: positiveInt(raw.maxCheckpoints, DEFAULT_MAX_CHECKPOINTS),
			maxBytes: positiveInt(raw.maxBytes, DEFAULT_MAX_BYTES),
			maxFileBytes: positiveInt(raw.maxFileBytes, DEFAULT_MAX_FILE_BYTES),
		};
	} catch {
		return {
			enabled: true,
			maxCheckpoints: DEFAULT_MAX_CHECKPOINTS,
			maxBytes: DEFAULT_MAX_BYTES,
			maxFileBytes: DEFAULT_MAX_FILE_BYTES,
		};
	}
}

/** The checkpoint anchor is the prompt's user message, which is the last user message on the branch. */
function resolveUserEntryId(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!entry) continue;
		if (entry.type === "message" && entry.message.role === "user") return entry.id;
	}
	return ctx.sessionManager.getLeafId() ?? undefined;
}

/** One-line preview of the user prompt that anchored a checkpoint, if it is still in the session. */
function promptPreview(ctx: ExtensionCommandContext, entryId: string): string | undefined {
	const entry = ctx.sessionManager.getEntry(entryId);
	if (entry?.type !== "message" || entry.message.role !== "user") return undefined;
	const content = entry.message.content;
	const text =
		typeof content === "string"
			? content
			: content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
	const oneLine = text.replace(/\s+/g, " ").trim();
	if (!oneLine) return undefined;
	return oneLine.length > PROMPT_PREVIEW_MAX ? `${oneLine.slice(0, PROMPT_PREVIEW_MAX - 1)}…` : oneLine;
}

function label(checkpoint: Checkpoint, index: number, prompt: string | undefined, stat: CheckpointStat | undefined): string {
	const time = new Date(checkpoint.timestamp).toLocaleTimeString();
	const names = checkpoint.files.slice(0, 3).map((file) => file.path).join(", ");
	const more = checkpoint.files.length > 3 ? `, +${checkpoint.files.length - 3}` : "";
	const parts = [`${index + 1}. ${time}`];
	if (prompt) parts.push(`"${prompt}"`);
	if (stat) parts.push(`+${stat.totalAdded} -${stat.totalRemoved}`);
	parts.push(`${names}${more}`);
	return parts.join(" · ");
}

/**
 * Ask which checkpoint to rewind to.
 *
 * TUI mode gets a multi-line, colored picker; other UI modes (RPC, print) keep
 * the one-line selector. The pi-tui helpers are imported lazily so this module
 * and its tests never need the terminal runtime.
 */
async function pickTarget(
	ctx: ExtensionCommandContext,
	ordered: Checkpoint[],
	prompts: Map<Checkpoint, string | undefined>,
	stats: Map<Checkpoint, CheckpointStat> | undefined,
): Promise<Checkpoint | undefined> {
	if (ctx.mode === "tui") {
		const lib = await import("@earendil-works/pi-tui");
		const entries: MenuEntry[] = ordered.map((checkpoint) => {
			const stat = stats?.get(checkpoint);
			return {
				time: new Date(checkpoint.timestamp).toLocaleTimeString(),
				prompt: prompts.get(checkpoint),
				added: stat?.totalAdded ?? 0,
				removed: stat?.totalRemoved ?? 0,
				files: stat?.files ?? checkpoint.files.map((file) => ({ path: file.path, added: 0, removed: 0, skipped: file.skipped !== undefined })),
			};
		});
		const picked = await pickCheckpoint(ctx, { truncateToWidth: lib.truncateToWidth }, entries);
		return picked === undefined ? undefined : ordered[picked];
	}
	const labels = ordered.map((checkpoint, index) =>
		label(checkpoint, index, prompts.get(checkpoint), stats?.get(checkpoint)),
	);
	const picked = await ctx.ui.select("Rewind to which prompt?", labels);
	if (picked === undefined) return undefined;
	return ordered[labels.indexOf(picked)];
}

function describe(report: RestoreReport): string {
	const parts: string[] = [];
	if (report.restored.length) parts.push(`${report.restored.length} restored`);
	if (report.deleted.length) parts.push(`${report.deleted.length} deleted`);
	if (report.skipped.length) parts.push(`${report.skipped.length} skipped`);
	if (report.unrestorable.length) parts.push(`${report.unrestorable.length} not captured`);
	if (report.missing.length) parts.push(`${report.missing.length} missing`);
	const hint = report.unrestorable.length ? " Uncaptured files were larger than maxFileBytes or past maxBytes." : "";
	return (parts.length ? `Code rewind: ${parts.join(", ")}.` : "Code rewind: nothing to change.") + hint;
}

function notify(ctx: ExtensionCommandContext | ExtensionContext, text: string, type: "info" | "warning" | "error"): void {
	try {
		if (ctx.hasUI) {
			ctx.ui.notify(text, type);
			return;
		}
	} catch {
		return;
	}
	console.log(text);
}

interface RewindOwner {
	id: symbol;
	sessionManager: unknown;
	isAlive: () => boolean;
}

function getRewindOwners(): Map<string, RewindOwner> {
	return ((globalThis as { __piRewindOwners?: Map<string, RewindOwner> }).__piRewindOwners ??= new Map());
}

function isContextAlive(ctx: ExtensionContext | undefined): boolean {
	if (!ctx) return false;
	try {
		void ctx.cwd;
		return true;
	} catch {
		return false;
	}
}

export default function rewindExtension(pi: ExtensionAPI): void {
	const instanceId = Symbol("rewind-instance");
	const owners = getRewindOwners();
	let activeCtx: ExtensionContext | undefined;
	let ownedBlobRoot: string | undefined;
	let ownedSessionEphemeral = false;
	let pickerOpen = false;
	let config = loadConfig();
	let blobs: BlobStore | undefined;
	let checkpoints: Checkpoint[] = [];
	let nextSeq = 1;
	let open: OpenRun | undefined;

	const referenced = (): Set<string> => {
		const hashes = new Set<string>();
		for (const checkpoint of checkpoints) {
			for (const file of checkpoint.files) if (file.hash) hashes.add(file.hash);
		}
		return hashes;
	};

	const referencedBytes = (): number => {
		if (!blobs) return 0;
		let total = 0;
		for (const hash of referenced()) total += blobs.sizeOf(hash);
		return total;
	};

	/** Drop oldest checkpoints until the count and byte budgets hold, then release their blobs. */
	const trim = (): void => {
		if (!blobs) return;
		while (checkpoints.length > config.maxCheckpoints && checkpoints.length > 1) {
			checkpoints.shift();
		}
		if (checkpoints.length > 1 && referencedBytes() > config.maxBytes) {
			// Evict the smallest prefix that actually reduces referenced bytes; roll back if an entire
			// prefix shares all blobs with the newest checkpoint so we never discard history for 0 gain.
			while (checkpoints.length > 1 && referencedBytes() > config.maxBytes) {
				const before = referencedBytes();
				const candidatePrefix: Checkpoint[] = [];
				let reduced = false;
				while (checkpoints.length > 1) {
					candidatePrefix.push(checkpoints.shift()!);
					if (referencedBytes() < before) {
						reduced = true;
						break;
					}
				}
				if (!reduced) {
					checkpoints.unshift(...candidatePrefix);
					break;
				}
			}
		}
		blobs.gc(referenced());
	};

	pi.on("session_start", (_event, ctx) => {
		if (ownedBlobRoot && owners.get(ownedBlobRoot)?.id === instanceId) {
			owners.delete(ownedBlobRoot);
		}
		ownedBlobRoot = undefined;
		ownedSessionEphemeral = false;
		activeCtx = ctx;
		config = loadConfig();
		open = undefined;
		checkpoints = [];
		nextSeq = 1;
		blobs = undefined;
		if (!config.enabled) return;
		const sessionId = ctx.sessionManager.getSessionId();
		if (!VALID_SESSION_ID.test(sessionId)) return;
		const blobRoot = join(agentDir(), "rewind", sessionId);
		const existingOwner = owners.get(blobRoot);
		if (
			existingOwner &&
			existingOwner.id !== instanceId &&
			existingOwner.sessionManager !== ctx.sessionManager
		) {
			if (existingOwner.isAlive()) {
				// An in-process side session (such as /btw) shares mainSessionId on a separate
				// SessionManager without unsettled captures or sibling branches; stay inert.
				return;
			}
			owners.delete(blobRoot);
		}
		ownedBlobRoot = blobRoot;
		const isPersisted = (ctx.sessionManager as { isPersisted?: () => boolean }).isPersisted;
		ownedSessionEphemeral = typeof isPersisted === "function" && isPersisted.call(ctx.sessionManager) === false;
		owners.set(blobRoot, {
			id: instanceId,
			sessionManager: ctx.sessionManager,
			isAlive: () => isContextAlive(activeCtx),
		});
		blobs = new BlobStore(blobRoot);
		// Restore is chronological, so checkpoints are collected across branches, not just the active one.
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== REWIND_ENTRY_TYPE) continue;
			const data = entry.data as Checkpoint | undefined;
			if (!data || typeof data !== "object" || typeof data.entryId !== "string" || !Array.isArray(data.files)) continue;
			checkpoints.push(data);
		}
		checkpoints.sort((a, b) => a.seq - b.seq);
		nextSeq = checkpoints.reduce((max, checkpoint) => Math.max(max, checkpoint.seq + 1), 1);

		// Inherit missing blobs from parent/ancestor sessions across `/fork`, `/clone`, or `pi --fork`.
		const missingHashes = new Set<string>();
		for (const checkpoint of checkpoints) {
			for (const file of checkpoint.files) {
				if (file.existed && !file.skipped && file.hash && !blobs.has(file.hash)) {
					missingHashes.add(file.hash);
				}
			}
		}
		if (missingHashes.size > 0) {
			for (const ancestorId of collectAncestorSessionIds(ctx)) {
				const ancestorStore = new BlobStore(join(agentDir(), "rewind", ancestorId));
				for (const hash of [...missingHashes]) {
					if (blobs.copyFrom(ancestorStore, hash)) {
						missingHashes.delete(hash);
					}
				}
				if (missingHashes.size === 0) break;
			}
		}

		// Drop prefix checkpoints whose blobs were previously evicted by `trim()`, so they do not
		// reappear as broken entries with missing blobs after `/reload` or `/resume`.
		while (
			checkpoints.length > 0 &&
			checkpoints[0]!.files.some((file) => file.existed && !file.skipped && file.hash && !blobs!.has(file.hash))
		) {
			checkpoints.shift();
		}

		trim();
		// Also reclaim blobs no surviving checkpoint references: leftovers from a run that crashed
		// before its entry was committed. Assumes one live pi process per session id.
		blobs.gc(referenced());
	});

	pi.on("session_shutdown", (event) => {
		activeCtx = undefined;
		const rootToClean = ownedSessionEphemeral && event?.reason && event.reason !== "reload" ? ownedBlobRoot : undefined;
		if (ownedBlobRoot && owners.get(ownedBlobRoot)?.id === instanceId) {
			owners.delete(ownedBlobRoot);
		}
		ownedBlobRoot = undefined;
		ownedSessionEphemeral = false;
		if (rootToClean) {
			try {
				rmSync(rootToClean, { recursive: true, force: true });
			} catch {}
		}
	});

	pi.on("before_agent_start", () => {
		if (!config.enabled) return;
		open = { files: new Map(), stagedByCallId: new Map(), bytes: 0 };
	});

	pi.on("tool_call", (event, ctx) => {
		if (!config.enabled || !blobs) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		// A continuation after the settle boundary has no fresh before_agent_start.
		open ??= { files: new Map(), stagedByCallId: new Map(), bytes: 0 };
		// Capture is best effort: a failed snapshot must never block the tool call.
		try {
			const path = event.input.path;
			if (typeof path !== "string") return;
			const relPath = toWorkspaceRelative(ctx.cwd, path);
			if (relPath === undefined || open.files.has(relPath)) return;
			const absolute = resolve(ctx.cwd, relPath);
			const callId = typeof (event as { toolCallId?: unknown }).toolCallId === "string"
				? (event as { toolCallId: string }).toolCallId
				: undefined;
			const recordCapture = (snapshot: SnapshotFile, addedBytes: number) => {
				open!.files.set(relPath, snapshot);
				open!.bytes += addedBytes;
				if (callId) {
					open!.stagedByCallId.set(callId, { relPath, snapshot, addedBytes });
				}
			};
			if (!existsSync(absolute)) {
				recordCapture({ path: relPath, hash: "", existed: false }, 0);
				return;
			}
			if (!isRestorableFile(absolute)) return;
			const size = statSync(absolute).size;
			if (size > config.maxFileBytes) {
				recordCapture({ path: relPath, hash: "", existed: true, skipped: "too-large" }, 0);
				return;
			}
			if (open.bytes + size > config.maxBytes) {
				recordCapture({ path: relPath, hash: "", existed: true, skipped: "over-budget" }, 0);
				return;
			}
			recordCapture({ path: relPath, hash: blobs.put(readFileSync(absolute)), existed: true }, size);
		} catch {
			// Ignore unreadable or unwritable paths.
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!open || !blobs) return;
		const callId = (event as { toolCallId?: unknown }).toolCallId;
		if (typeof callId !== "string") return;
		const staged = open.stagedByCallId.get(callId);
		if (!staged) return;
		open.stagedByCallId.delete(callId);
		if (!event.isError) return;

		// Blocked, cancelled, or validation-failed tool calls leave the target file unchanged;
		// roll back the staged capture so `/rewind` never deletes or overwrites untouched user files.
		try {
			const absolute = resolve(ctx.cwd, staged.relPath);
			const existsNow = existsSync(absolute);
			let unchanged = false;
			if (!staged.snapshot.existed) {
				unchanged = !existsNow;
			} else if (!staged.snapshot.skipped && existsNow && isRestorableFile(absolute)) {
				const sizeNow = statSync(absolute).size;
				if (sizeNow <= config.maxFileBytes) {
					unchanged = sha256(readFileSync(absolute)) === staged.snapshot.hash;
				}
			} else if (staged.snapshot.skipped && existsNow) {
				unchanged = true;
			}
			if (unchanged && open.files.get(staged.relPath) === staged.snapshot) {
				open.files.delete(staged.relPath);
				open.bytes = Math.max(0, open.bytes - staged.addedBytes);
			}
		} catch {
			// Keep staged snapshot if post-error verification fails.
		}
	});

	/** Turn the open run's captures into a checkpoint, or undefined when there is nothing to save. */
	const buildCheckpoint = (ctx: ExtensionContext): Checkpoint | undefined => {
		const run = open;
		open = undefined;
		if (!config.enabled || !blobs || !run || run.files.size === 0) return undefined;
		// Resolve at settle: the branch is complete, so the last user message is this run's prompt.
		const entryId = resolveUserEntryId(ctx);
		if (!entryId) return undefined;
		const checkpoint: Checkpoint = {
			entryId,
			seq: nextSeq++,
			timestamp: Date.now(),
			files: [...run.files.values()],
		};
		checkpoints.push(checkpoint);
		trim();
		return checkpoint;
	};

	pi.on("agent_before_settle", (event, ctx) => {
		const checkpoint = buildCheckpoint(ctx);
		if (!checkpoint) return;
		const existing = Array.isArray((event as { entries?: unknown[] }).entries)
			? ((event as { entries: unknown[] }).entries as Array<{ type: "custom"; customType: string; data: unknown }>)
			: [];
		return { entries: [...existing, { type: "custom", customType: REWIND_ENTRY_TYPE, data: checkpoint }] };
	});

	pi.on("agent_settled", (_event, ctx) => {
		// An aborted run never reaches the settle boundary, so persist its captures here.
		const checkpoint = buildCheckpoint(ctx);
		if (checkpoint) pi.appendEntry(REWIND_ENTRY_TYPE, checkpoint);
	});

	pi.registerCommand("rewind", {
		description: "Restore files to a previous prompt (file checkpoints)",
		handler: async (_args, ctx) => {
			if (!config.enabled) {
				notify(
					ctx,
					'File checkpoints are disabled. Set "enabled": true in ~/.pi/agent/rewind.json and run /reload.',
					"warning",
				);
				return;
			}
			if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
				notify(ctx, "Wait for the current response to finish before rewinding.", "warning");
				return;
			}
			if (checkpoints.length === 0) {
				notify(ctx, "No file checkpoints in this session yet. Checkpoints are created when pi edits files.", "info");
				return;
			}
			if (!ctx.hasUI) {
				notify(ctx, `File checkpoints: ${checkpoints.length}`, "info");
				return;
			}
			if (pickerOpen) return;
			pickerOpen = true;
			try {
				const ordered = [...checkpoints].reverse();
				const prompts = new Map(ordered.map((checkpoint) => [checkpoint, promptPreview(ctx, checkpoint.entryId)]));
				const stats = blobs ? summarizeCheckpoints(ctx.cwd, checkpoints, blobs, config.maxFileBytes) : undefined;
				const target = await pickTarget(ctx, ordered, prompts, stats);
				if (!target || !isContextAlive(ctx)) return;
				const action = await ctx.ui.select(label(target, 0, prompts.get(target), stats?.get(target)), [...ACTIONS]);
				if (!action || action === "Never mind" || !isContextAlive(ctx)) return;
				if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
					notify(ctx, "Session became busy; run /rewind again once the response finishes.", "warning");
					return;
				}

				const restoreCode = action !== "Restore conversation only";
				const restoreConversation = action !== "Restore code only";
				if (restoreConversation) {
					try {
						const result = await ctx.navigateTree(target.entryId);
						if (result.cancelled) {
							notify(ctx, "Conversation rewind cancelled; files left untouched.", "warning");
							return;
						}
					} catch (error) {
						notify(ctx, `Conversation rewind failed: ${error instanceof Error ? error.message : String(error)}`, "error");
						return;
					}
				}
				if (restoreCode && blobs && isContextAlive(ctx)) {
					const report = applyRestore(ctx.cwd, planRestore(checkpoints, target), blobs);
					const incomplete = report.missing.length > 0 || report.unrestorable.length > 0;
					notify(ctx, describe(report), incomplete ? "warning" : "info");
				}
			} finally {
				pickerOpen = false;
			}
		},
	});

	// Shortcut handlers only get a base ExtensionContext, which has no
	// navigateTree. Re-dispatch through the command pipeline so the shortcut
	// runs with the same command context as typing /rewind.
	pi.registerShortcut("ctrl+alt+r", {
		description: "Restore files to a previous prompt (file checkpoints)",
		handler: (ctx) => {
			if (!ctx.isIdle()) {
				notify(ctx, "Wait for the current response to finish before rewinding.", "warning");
				return;
			}
			pi.sendUserMessage("/rewind", { expandPromptTemplates: true });
		},
	});
}
