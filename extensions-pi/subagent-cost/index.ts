import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CostPublisher, observeAppends, REGISTRATION, registrationIn, type Registration } from "./accounting.ts";
import { CostLedger, ledgerDirectory, publish, sessionPath } from "./ledger.ts";
import { installPresentation, SUMMARY } from "./presentation.ts";

/** Pi versions whose SessionManager routes every append through a synchronous `_appendEntry`. */
const LEGACY_ADAPTER_VERSIONS = ["1.0.4", "1.1.0", "1.2.0"];

interface EphemeralChildIdentity {
	sessionId: string;
	childFile: string;
}

interface SubagentCostOwner {
	id: symbol;
	sessionManager: unknown;
	isAlive: () => boolean;
}

/** Stable synthetic child paths for `--no-session` child SessionManagers across `/reload` (re-minted on `/fork`). */
const ephemeralChildFiles: WeakMap<object, EphemeralChildIdentity> = ((
	globalThis as { __piSubagentCostEphemeralV2?: WeakMap<object, EphemeralChildIdentity> }
).__piSubagentCostEphemeralV2 ??= new WeakMap());

function getCostOwners(): Map<string, SubagentCostOwner> {
	return ((globalThis as { __piSubagentCostOwners?: Map<string, SubagentCostOwner> }).__piSubagentCostOwners ??=
		new Map());
}

function isContextAlive(ctx: ExtensionContext): boolean {
	try {
		void ctx.mode;
		return true;
	} catch {
		return false;
	}
}

export function isSupportedPiVersion(version: string): boolean {
	if (LEGACY_ADAPTER_VERSIONS.includes(version)) return true;
	const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major > 1 || (major === 1 && minor >= 10);
}

export default function subagentCost(pi: ExtensionAPI): void {
	installPresentation();
	const instanceId = Symbol("subagent-cost-instance");
	const owners = getCostOwners();
	let release: (() => void) | undefined;
	let reconcile: (() => void) | undefined;
	let flush: (() => void) | undefined;

	pi.on("session_start", (event, ctx) => {
		release?.();
		const manager = ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const file = manager.getSessionFile();
		const existingOwner = owners.get(sessionId);
		if (
			!file &&
			ctx.mode === "print" &&
			existingOwner &&
			existingOwner.id !== instanceId &&
			existingOwner.sessionManager !== manager
		) {
			if (existingOwner.isAlive()) {
				// Secondary in-process side session (such as /btw) sharing mainSessionId; stay inert.
				return;
			}
			owners.delete(sessionId);
		}

		let active = true;
		owners.set(sessionId, {
			id: instanceId,
			sessionManager: manager,
			isAlive: () => active && isContextAlive(ctx),
		});

		let warned = false;
		const failed = (error: unknown) => {
			if (!isContextAlive(ctx)) {
				release?.();
				return;
			}
			if (warned) return;
			warned = true;
			const message = `subagent-cost: ${error instanceof Error ? error.message : String(error)}. Totals may be stale; check storage and /reload.`;
			try {
				if (ctx.hasUI) {
					ctx.ui.setStatus("subagent-cost", "subagent cost unavailable/stale");
					ctx.ui.notify(message, "warning");
				} else console.error(message);
			} catch { /* A broken UI/stderr must not turn accounting into an agent failure. */ }
		};
		const safely = (action: () => void) => { try { action(); } catch (error) { failed(error); } };
		let ledger: CostLedger | undefined;
		let publisher: CostPublisher | undefined;
		let unobserve: (() => void) | undefined;
		let summary: ((refresh?: boolean) => { costUSD: number; count: number }) | undefined;
		release = () => {
			active = false;
			if (owners.get(sessionId)?.id === instanceId) owners.delete(sessionId);
			safely(() => publisher?.flush());
			unobserve?.();
			ledger?.close();
			if (Reflect.get(manager, SUMMARY) === summary) Reflect.deleteProperty(manager, SUMMARY);
			reconcile = undefined;
			flush = undefined;
			release = undefined;
		};
		const allowInheritedParent = event?.reason !== "new" && event?.reason !== "resume";
		try {
			let childFile: string | undefined;
			if (file) {
				childFile = sessionPath(file);
				ledger = new CostLedger(childFile, () => {
					if (!isContextAlive(ctx)) {
						release?.();
						return;
					}
					// setStatus requests a render even for an absent status. No extra footer label.
					if (ctx.mode === "tui") ctx.ui.setStatus("subagent-cost", warned ? "subagent cost unavailable/stale" : undefined);
				}, failed);
				summary = (refresh = false) => {
					if (refresh) ledger!.reconcile();
					return ledger!.summary();
				};
				Reflect.set(manager, SUMMARY, summary);
				reconcile = () => ledger!.reconcile();
			} else {
				// Standalone `--no-session` parents create no ledger, while `--no-session` child
				// subagents launched with PI_SUBAGENT_PARENT_SESSION_FILE still publish to their parent.
				const cached = ephemeralChildFiles.get(manager);
				if (cached && cached.sessionId === sessionId) {
					childFile = cached.childFile;
				} else {
					const inheritedParent = allowInheritedParent ? process.env.PI_SUBAGENT_PARENT_SESSION_FILE?.trim() : undefined;
					if (!inheritedParent) return;
					const parent = sessionPath(inheritedParent);
					childFile = join(ledgerDirectory(parent), "ephemeral", `${sessionId}-${randomUUID()}.jsonl`);
					ephemeralChildFiles.set(manager, { sessionId, childFile });
				}
			}
			publisher = startPublisher(pi, ctx, childFile, allowInheritedParent);
			if (publisher) {
				unobserve = observeAppends(manager, (entry) => {
					publisher!.add(entry);
					publisher!.flush();
				}, failed);
				flush = () => safely(() => publisher!.flush());
				flush();
			}
		} catch (error) { failed(error); }
	});
	pi.on("before_agent_start", () => { reconcile?.(); flush?.(); });
	pi.on("agent_settled", () => { flush?.(); });
	pi.on("session_shutdown", () => { release?.(); });
}

function startPublisher(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	childFile: string,
	allowInheritedParent: boolean,
): CostPublisher | undefined {
	const entries = ctx.sessionManager.getEntries();
	const existing = registrationIn(entries, childFile);
	const inheritedParent = allowInheritedParent ? process.env.PI_SUBAGENT_PARENT_SESSION_FILE : undefined;
	if (!existing && !inheritedParent) return;
	const parent = sessionPath(existing?.registration.parentSessionFile ?? inheritedParent!);
	if (parent === childFile) return;
	// No post-append extension event covers cache warming/arbitrary usage in this host version.
	if (!isSupportedPiVersion(VERSION)) {
		throw new Error(`Append adapter supports Pi ${LEGACY_ADAPTER_VERSIONS.join(", ")}, or >=1.10.0, found ${VERSION}; update subagent-cost`);
	}
	const registration: Registration = existing?.registration ?? {
		childSessionFile: childFile,
		childSessionId: ctx.sessionManager.getSessionId(),
		parentSessionFile: parent,
	};
	if (!existing) {
		// This marker is the exact baseline: inherited fork history (including older markers)
		// and pre-install usage precede it. It is non-context state and survives compaction.
		pi.appendEntry(REGISTRATION, registration);
	}
	const publisher = new CostPublisher(registration, publish);
	if (existing) for (let i = existing.index + 1; i < entries.length; i++) publisher.add(entries[i]!);
	return publisher;
}
