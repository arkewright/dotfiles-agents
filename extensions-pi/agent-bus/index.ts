/**
 * agent-bus extension: zero-daemon cross-agent messaging over a shared local maildir bus.
 *
 * - Default bus is `"default"` (shared across Pi instances for the same user; override with
 *   `--agent-bus`, `PI_AGENT_BUS`, or `/agents bus <name>`).
 * - Default agent name is the `~`-formatted cwd path (keeping `/` as `/`), with `#2`, `#3`, ...
 *   suffixes on collision. Names are claimed atomically via `O_CREAT|O_EXCL`.
 * - Compaction- and tree-safe: inbox draining pauses on `session_before_compact` /
 *   `session_before_tree` and flushes once `session_compact` / `session_compact_failed` /
 *   `session_tree` completes, avoiding concurrent `_startRun()` races during compaction.
 * - Three tools: `agent_list`, `agent_send`, and `agent_kill` (graceful self-shutdown).
 * - Zero tmux coupling and zero footer status footprint.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	AGENT_BUS_ENV,
	AGENT_BUS_FLAG,
	AGENT_NAME_ENV,
	AGENT_NAME_FLAG,
	AGENT_PARENT_ENV,
	AgentBusClient,
	busRootDir,
	DEFAULT_BUS_NAME,
	isValidAgentName,
	isValidBusName,
	type MailMessage,
	type PeerRecord,
	type SendMailResult,
} from "./bus.ts";
import { createAgentMailMessageRenderer, createAgentToolRenderers } from "./renderers.ts";

/** Synchronous discovery channel on `pi.events` for optional cross-extension inspection. */
export const AGENT_BUS_CHANNEL = "pi.agent-bus:get";
/** Broadcast event emitted on `pi.events` whenever this agent's bus name changes. */
export const AGENT_BUS_RENAMED_CHANNEL = "pi.agent-bus:renamed";

export interface AgentBusRenamedEvent {
	bus: string;
	oldName: string;
	newName: string;
}

export interface AgentBusProvider {
	getBus(): string;
	getName(): string;
	isExplicitName?(): boolean;
	listPeers(): PeerRecord[];
	send(to: string, message: string): SendMailResult;
	rename(newName: string): string;
}

export type AgentBusProviderReply = (provider: AgentBusProvider) => void;

interface BusOwner {
	id: symbol;
	isAlive: () => boolean;
}

interface InFlightMailEntry {
	sessionId: string | undefined;
	mail: MailMessage;
}

interface GlobalBusState {
	client: AgentBusClient | undefined;
	deliver: (mail: MailMessage) => void;
	owner: BusOwner | undefined;
	exitHookInstalled: boolean;
	killed: boolean;
	explicitName: boolean;
	inFlightMail: Map<string, InFlightMailEntry>;
	reloadOrphanTimer: ReturnType<typeof setTimeout> | undefined;
}

const COMPACT_RESUME_DELAY_MS = 50;
const TREE_HOLD_MAX_MS = 60_000;
const RELOAD_ORPHAN_TIMEOUT_MS = 15_000;

const unboundDeliver = (): never => {
	throw new Error("Agent bus runtime is not bound.");
};

function mailKey(mail: Pick<MailMessage, "id" | "seq">): string {
	return `${mail.id}:${mail.seq}`;
}

function getGlobalState(): GlobalBusState {
	const holder = globalThis as { __piAgentBus?: GlobalBusState };
	if (!holder.__piAgentBus) {
		holder.__piAgentBus = {
			client: undefined,
			deliver: unboundDeliver,
			owner: undefined,
			exitHookInstalled: false,
			killed: false,
			explicitName: false,
			inFlightMail: new Map(),
			reloadOrphanTimer: undefined,
		};
	} else {
		holder.__piAgentBus.inFlightMail ??= new Map();
		holder.__piAgentBus.killed ??= false;
		holder.__piAgentBus.explicitName ??= false;
	}
	if (!holder.__piAgentBus.exitHookInstalled) {
		holder.__piAgentBus.exitHookInstalled = true;
		process.once("exit", () => {
			holder.__piAgentBus?.client?.close();
		});
	}
	return holder.__piAgentBus;
}

export function formatIncomingMail(mail: MailMessage): string {
	const suffix = mail.broadcast ? " (broadcast)" : "";
	return `[agent-mail from ${mail.from} → ${mail.to}${suffix}]\n${mail.message}`;
}

function modelLabel(ctx: ExtensionContext): string | undefined {
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

function notify(ctx: ExtensionContext | undefined, text: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx) {
		try {
			if (ctx.hasUI) {
				ctx.ui.notify(text, level);
				return;
			}
		} catch {
			// Stale context after reload, session replacement, or disposal.
			return;
		}
	}
	if (level === "info") console.log(text);
	else console.error(text);
}

function formatPeerList(bus: string, selfName: string, peers: readonly PeerRecord[], selfParent?: string): string {
	const header = `Bus: ${bus} · You: ${selfName} (${peers.length} online)`;
	if (peers.length === 0) return header;
	const lines = peers.map((peer) => {
		const tags: string[] = [peer.status];
		if (peer.name === selfName) tags.push("self");
		if (selfParent && peer.name === selfParent) tags.push("parent");
		if (peer.parent === selfName) tags.push("child");
		if (peer.model) tags.push(peer.model);
		if (peer.sessionName) tags.push(JSON.stringify(peer.sessionName));
		const dirNote = peer.displayCwd !== peer.name ? ` · ${peer.displayCwd}` : "";
		return `- ${peer.name} [${tags.join(", ")}]${dirNote}`;
	});
	return `${header}\n${lines.join("\n")}`;
}

function busGuideline(client: AgentBusClient): string {
	const parent = client.record.parent;
	const parentPart = parent ? ` (parent: ${JSON.stringify(parent)})` : "";
	return (
		`Agent bus ${JSON.stringify(client.bus)}: your agent name is ${JSON.stringify(client.name)}${parentPart}. ` +
		"Use agent_list to see online Pi peers, agent_send to message peers, agent_rename to update your own name when needed, " +
		"and agent_kill to gracefully shut down yourself once your assigned task is complete and exiting is intended. " +
		"Do not send pure acknowledgment replies to avoid message loops."
	);
}

function readFlagString(pi: ExtensionAPI, flagName: string, envName: string): string | undefined {
	const flag = pi.getFlag(flagName);
	if (typeof flag === "string" && flag.trim().length > 0) return flag.trim();
	const env = process.env[envName];
	if (typeof env === "string" && env.trim().length > 0) return env.trim();
	return undefined;
}

function isContextAlive(ctx: ExtensionContext | undefined): boolean {
	if (!ctx) return false;
	try {
		void ctx.mode;
		return true;
	} catch {
		return false;
	}
}

export default function agentBusExtension(pi: ExtensionAPI): void {
	pi.registerFlag(AGENT_BUS_FLAG, {
		description: `Agent bus room name (default "${DEFAULT_BUS_NAME}", env ${AGENT_BUS_ENV})`,
		type: "string",
	});
	pi.registerFlag(AGENT_NAME_FLAG, {
		description: `Preferred agent name on the bus (default ~ cwd path, env ${AGENT_NAME_ENV})`,
		type: "string",
	});

	const globalState = getGlobalState();
	const instanceId = Symbol("agent-bus-instance");
	let activeCtx: ExtensionContext | undefined;
	let secondary = false;
	let running = false;
	let compacting = false;
	let treeHoldTimer: ReturnType<typeof setTimeout> | undefined;

	const clearTreeHoldTimer = (): void => {
		if (treeHoldTimer !== undefined) {
			clearTimeout(treeHoldTimer);
			treeHoldTimer = undefined;
		}
	};

	const clearReloadOrphanTimer = (): void => {
		if (globalState.reloadOrphanTimer !== undefined) {
			clearTimeout(globalState.reloadOrphanTimer);
			globalState.reloadOrphanTimer = undefined;
		}
	};

	const hasOtherLiveOwner = (): boolean => {
		const current = globalState.owner;
		if (!current || current.id === instanceId) return false;
		if (current.isAlive()) return true;
		globalState.owner = undefined;
		return false;
	};

	/** True when an in-process side session (e.g. /btw) loaded extensions while the main session is active. */
	const isSecondary = (): boolean => secondary || hasOtherLiveOwner();

	const currentSessionId = (): string | undefined => {
		try {
			return activeCtx?.sessionManager.getSessionId();
		} catch {
			return undefined;
		}
	};

	const requeueUnconfirmedMail = (sessionId: string | undefined): void => {
		const client = globalState.client;
		for (const [key, entry] of [...globalState.inFlightMail.entries()]) {
			globalState.inFlightMail.delete(key);
			if (client && !client.closed && entry.sessionId === sessionId) {
				try {
					client.requeue(entry.mail);
				} catch {
					// Best-effort requeue.
				}
			}
		}
	};

	const defaultDeliver = (mail: MailMessage) => {
		if (!isContextAlive(activeCtx)) {
			throw new Error("Agent bus session context is stale.");
		}
		const sessionId = currentSessionId();
		const key = mailKey(mail);
		globalState.inFlightMail.set(key, { sessionId, mail });
		try {
			pi.sendMessage(
				{
					customType: "agent-mail",
					content: formatIncomingMail(mail),
					display: true,
					details: mail,
				},
				{ triggerTurn: true, deliverAs: "steer" },
			);
		} catch (error) {
			globalState.inFlightMail.delete(key);
			throw error;
		}
	};

	pi.registerMessageRenderer("agent-mail", createAgentMailMessageRenderer());

	function ensureClient(ctx: ExtensionContext): AgentBusClient {
		if (globalState.killed) {
			throw new Error("Agent bus was shut down by agent_kill.");
		}
		const root = busRootDir();
		let client = globalState.client;
		if (client && !client.closed && client.rootDir === root) {
			client.onMail = (mail) => globalState.deliver(mail);
			client.updateMeta({
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				sessionName: ctx.sessionManager.getSessionName() ?? undefined,
				model: modelLabel(ctx),
				status: compacting ? "compacting" : running ? "busy" : "idle",
			});
			return client;
		}
		if (client && !client.closed) {
			client.close();
		}

		const requestedBus = readFlagString(pi, AGENT_BUS_FLAG, AGENT_BUS_ENV);
		const bus = requestedBus && isValidBusName(requestedBus) ? requestedBus : DEFAULT_BUS_NAME;
		if (requestedBus && !isValidBusName(requestedBus)) {
			notify(
				ctx,
				`agent-bus: invalid bus name ${JSON.stringify(requestedBus)}; using "${DEFAULT_BUS_NAME}".`,
				"warning",
			);
		}

		const requestedName = readFlagString(pi, AGENT_NAME_FLAG, AGENT_NAME_ENV);
		const validRequestedName = requestedName && isValidAgentName(requestedName) ? requestedName : undefined;
		globalState.explicitName = Boolean(validRequestedName);
		if (requestedName && !validRequestedName) {
			notify(
				ctx,
				`agent-bus: invalid agent name ${JSON.stringify(requestedName)}; falling back to cwd path.`,
				"warning",
			);
		}

		const parent = process.env[AGENT_PARENT_ENV]?.trim() || undefined;
		client = new AgentBusClient({
			rootDir: root,
			bus,
			requestedName: validRequestedName,
			allowSuffix: true,
			cwd: ctx.cwd,
			parent,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionName: ctx.sessionManager.getSessionName() ?? undefined,
			model: modelLabel(ctx),
			onMail: (mail) => globalState.deliver(mail),
		});
		globalState.client = client;
		return client;
	}

	function requireClient(ctx?: ExtensionContext): AgentBusClient {
		if (globalState.killed) {
			throw new Error("Agent bus was shut down by agent_kill.");
		}
		if (ctx) return ensureClient(ctx);
		const existing = globalState.client;
		if (existing && !existing.closed && existing.rootDir === busRootDir()) return existing;
		if (activeCtx) {
			try {
				return ensureClient(activeCtx);
			} catch {
				activeCtx = undefined;
			}
		}
		if (existing && !existing.closed) return existing;
		throw new Error("Agent bus is not active.");
	}

	function renameClient(client: AgentBusClient, newName: string): { oldName: string; newName: string } {
		const oldName = client.name;
		const updated = client.rename(newName);
		globalState.explicitName = true;
		if (updated !== oldName) {
			pi.events.emit(AGENT_BUS_RENAMED_CHANNEL, {
				bus: client.bus,
				oldName,
				newName: updated,
			} satisfies AgentBusRenamedEvent);
		}
		return { oldName, newName: updated };
	}

	const provider: AgentBusProvider = {
		getBus: () => requireClient().bus,
		getName: () => requireClient().name,
		isExplicitName: () => globalState.explicitName,
		listPeers: () => requireClient().listPeers(),
		send: (to, message) => requireClient().send(to, message),
		rename: (newName) => renameClient(requireClient(), newName).newName,
	};

	pi.events.on(AGENT_BUS_CHANNEL, (reply) => {
		if (typeof reply === "function") (reply as AgentBusProviderReply)(provider);
	});

	pi.on("session_start", (_event, ctx) => {
		secondary = hasOtherLiveOwner();
		if (secondary) return;
		clearReloadOrphanTimer();
		clearTreeHoldTimer();
		globalState.killed = false;
		activeCtx = ctx;
		globalState.owner = { id: instanceId, isAlive: () => isContextAlive(activeCtx) };
		globalState.deliver = defaultDeliver;
		running = false;
		compacting = false;
		const client = ensureClient(ctx);
		requeueUnconfirmedMail(ctx.sessionManager.getSessionId());
		// Resume any hold left from a previous /reload, /new, /resume, or /fork.
		client.resume("reloading", 0);
		client.resume("compacting", 0);
		client.resume("tree", 0);
		client.drain();
	});

	pi.on("message_end", (event) => {
		if (isSecondary()) return;
		const msg = event.message as { role?: unknown; customType?: unknown; details?: Partial<MailMessage> };
		if (msg.role === "custom" && msg.customType === "agent-mail" && msg.details?.id !== undefined && msg.details?.seq !== undefined) {
			globalState.inFlightMail.delete(mailKey({ id: msg.details.id, seq: msg.details.seq }));
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		const client = isSecondary()
			? (globalState.client && !globalState.client.closed ? globalState.client : undefined)
			: (() => {
					activeCtx = ctx;
					const c = ensureClient(ctx);
					clearTreeHoldTimer();
					c.resume("tree", 0);
					return c;
				})();
		if (!client) return;
		const text = busGuideline(client);
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (!guidelines.includes(text)) guidelines.push(text);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (isSecondary()) return;
		activeCtx = ctx;
		running = true;
		clearTreeHoldTimer();
		const client = ensureClient(ctx);
		client.resume("tree", 0);
		if (!compacting) client.updateMeta({ status: "busy" });
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (isSecondary()) return;
		activeCtx = ctx;
		running = false;
		const client = globalState.client;
		if (client && !client.closed && !compacting) {
			client.updateMeta({ status: "idle" });
		}
		if (globalState.inFlightMail.size > 0 && client && !client.closed) {
			requeueUnconfirmedMail(ctx.sessionManager.getSessionId());
			if (!compacting) client.drain();
		}
	});

	pi.on("model_select", (_event, ctx) => {
		if (isSecondary()) return;
		activeCtx = ctx;
		const client = globalState.client;
		if (client && !client.closed) client.updateMeta({ model: modelLabel(ctx) });
	});

	pi.on("session_info_changed", (_event, ctx) => {
		if (isSecondary()) return;
		activeCtx = ctx;
		const client = globalState.client;
		if (client && !client.closed) {
			client.updateMeta({ sessionName: ctx.sessionManager.getSessionName() ?? undefined });
		}
	});

	// Hold inbox delivery while compaction runs so sendCustomMessage never starts a concurrent
	// run against an active compaction. Flush shortly after compaction finishes (50ms avoids racing
	// with overflow auto-retry starting a new turn).
	pi.on("session_before_compact", (_event, ctx) => {
		if (isSecondary()) return;
		activeCtx = ctx;
		compacting = true;
		const client = ensureClient(ctx);
		client.pause("compacting");
		client.updateMeta({ status: "compacting" });
	});

	const finishCompaction = (ctx: ExtensionContext) => {
		if (isSecondary()) return;
		activeCtx = ctx;
		compacting = false;
		const client = globalState.client;
		if (!client || client.closed) return;
		client.updateMeta({ status: running ? "busy" : "idle" });
		client.resume("compacting", COMPACT_RESUME_DELAY_MS);
	};

	pi.on("session_compact", (_event, ctx) => finishCompaction(ctx));
	pi.on("session_compact_failed", (_event, ctx) => finishCompaction(ctx));

	pi.on("session_before_tree", (event, ctx) => {
		if (isSecondary()) return;
		activeCtx = ctx;
		const client = ensureClient(ctx);
		client.pause("tree");
		clearTreeHoldTimer();
		const releaseTreeHold = () => {
			clearTreeHoldTimer();
			if (!client.closed) client.resume("tree", 0);
		};
		event.signal?.addEventListener("abort", releaseTreeHold, { once: true });
		treeHoldTimer = setTimeout(releaseTreeHold, TREE_HOLD_MAX_MS);
		treeHoldTimer.unref?.();
	});

	pi.on("session_tree", (_event, ctx) => {
		if (isSecondary()) return;
		activeCtx = ctx;
		clearTreeHoldTimer();
		const client = globalState.client;
		if (client && !client.closed) client.resume("tree", 0);
	});

	pi.on("session_shutdown", (event) => {
		if (isSecondary()) return;
		const shuttingSessionId = currentSessionId();
		clearTreeHoldTimer();
		activeCtx = undefined;
		if (globalState.owner?.id === instanceId) globalState.owner = undefined;
		if (globalState.deliver === defaultDeliver) globalState.deliver = unboundDeliver;
		const client = globalState.client;
		if (!client || client.closed) {
			globalState.inFlightMail.clear();
			return;
		}
		if (event.reason === "quit") {
			clearReloadOrphanTimer();
			globalState.inFlightMail.clear();
			client.pause("shutting-down");
			client.close();
			globalState.client = undefined;
		} else {
			// Keep the claimed agent name across /reload, /new, /resume, and /fork while holding mail.
			client.pause("reloading");
			if (event.reason === "reload") {
				requeueUnconfirmedMail(shuttingSessionId);
			} else {
				globalState.inFlightMail.clear();
			}
			clearReloadOrphanTimer();
			globalState.reloadOrphanTimer = setTimeout(() => {
				globalState.reloadOrphanTimer = undefined;
				if (!globalState.owner && globalState.client === client && !client.closed) {
					client.close();
					globalState.client = undefined;
				}
			}, RELOAD_ORPHAN_TIMEOUT_MS);
			globalState.reloadOrphanTimer.unref?.();
		}
	});

	pi.registerTool({
		name: "agent_list",
		label: "agent_list",
		description:
			"List all live Pi agents currently registered on the shared agent bus, including your own " +
			"agent name, each peer's status (idle, busy, or compacting), working directory, and model.",
		parameters: Type.Object({}),
		...createAgentToolRenderers("list"),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			if (!isSecondary()) activeCtx = ctx;
			const client = isSecondary() ? requireClient() : ensureClient(ctx);
			const peers = client.listPeers();
			const others = peers.filter((p) => p.name !== client.name).length;
			const summary = `${peers.length} online (${others} peer${others === 1 ? "" : "s"}) · bus ${client.bus}`;
			return {
				content: [{ type: "text", text: formatPeerList(client.bus, client.name, peers, client.record.parent) }],
				details: { bus: client.bus, name: client.name, summary },
			};
		},
	});

	pi.registerTool({
		name: "agent_send",
		label: "agent_send",
		description:
			'Send a message to another online Pi agent on the same bus (or "*" to broadcast to all ' +
			"other online peers). Delivered asynchronously into the recipient's turn; if a recipient is " +
			"compacting, the message queues safely until compaction finishes. Avoid sending pure " +
			"acknowledgment replies.",
		parameters: Type.Object({
			to: Type.String({ description: 'Exact recipient agent name from agent_list, or "*" to broadcast.' }),
			message: Type.String({ description: "Message text to deliver to the recipient." }),
		}),
		...createAgentToolRenderers("send"),
		async execute(_toolCallId, params: { to: string; message: string }, _signal, _onUpdate, ctx: ExtensionToolContext) {
			if (!isSecondary()) activeCtx = ctx;
			const client = isSecondary() ? requireClient() : ensureClient(ctx);
			const result = client.send(params.to, params.message);
			if (result.delivered.length === 0) {
				const text = `No other agents are online on bus ${JSON.stringify(client.bus)}; broadcast not sent.`;
				return {
					content: [{ type: "text", text }],
					details: { bus: client.bus, name: client.name, to: params.to, delivered: [], compacting: [], summary: "no peers online" },
				};
			}
			const targetText = params.to.trim() === "*"
				? `${result.delivered.length} peer(s): ${result.delivered.join(", ")}`
				: result.delivered[0]!;
			const compactNote = result.compacting.length > 0
				? ` (currently compacting — queued in inbox until compaction finishes: ${result.compacting.join(", ")})`
				: "";
			const text = `Sent message to ${targetText}${compactNote}.`;
			const summary = result.compacting.length > 0
				? `queued for ${targetText} (compacting)`
				: `sent to ${targetText}`;
			return {
				content: [{ type: "text", text }],
				details: {
					bus: client.bus,
					name: client.name,
					to: params.to,
					delivered: result.delivered,
					compacting: result.compacting,
					summary,
				},
			};
		},
	});

	pi.registerTool({
		name: "agent_rename",
		label: "agent_rename",
		description:
			"Atomically rename THIS agent on the shared agent bus (migrates unread mail and notifies " +
			"local extensions such as jobs so job/tmux window names stay in sync). Names must be non-empty " +
			'with no whitespace and cannot be "*".',
		parameters: Type.Object({
			name: Type.String({ description: "New unique name for this agent on the bus." }),
		}),
		...createAgentToolRenderers("rename"),
		async execute(_toolCallId, params: { name: string }, _signal, _onUpdate, ctx: ExtensionToolContext) {
			if (isSecondary()) {
				throw new Error("agent_rename cannot be called from a secondary side session.");
			}
			activeCtx = ctx;
			const client = ensureClient(ctx);
			const { oldName, newName } = renameClient(client, params.name);
			return {
				content: [
					{
						type: "text",
						text: `Renamed agent on bus ${JSON.stringify(client.bus)} from ${JSON.stringify(oldName)} to ${JSON.stringify(newName)}.`,
					},
				],
				details: {
					bus: client.bus,
					previousName: oldName,
					name: newName,
					summary: `${JSON.stringify(oldName)} → ${JSON.stringify(newName)}`,
				},
			};
		},
	});

	pi.registerTool({
		name: "agent_kill",
		label: "agent_kill",
		executionMode: "sequential",
		description:
			"Gracefully terminate THIS Pi agent process itself. Unregisters from the agent bus, stops " +
			"accepting incoming messages, and requests Pi shutdown. Call only when your assigned work is " +
			"complete and exiting yourself is intended.",
		parameters: Type.Object({
			reason: Type.Optional(Type.String({ description: "Short reason for shutting down (optional)." })),
		}),
		...createAgentToolRenderers("kill"),
		async execute(_toolCallId, params: { reason?: string }, _signal, _onUpdate, ctx: ExtensionToolContext) {
			if (isSecondary()) {
				throw new Error("agent_kill cannot be called from a secondary side session.");
			}
			activeCtx = ctx;
			const client = ensureClient(ctx);
			const myName = client.name;
			const myBus = client.bus;
			const reason = params.reason?.trim() || undefined;

			// Immediately unregister and mark killed so sibling/subsequent calls never resurrect the peer.
			globalState.killed = true;
			globalState.inFlightMail.clear();
			clearReloadOrphanTimer();
			client.pause("shutting-down");
			client.close();
			if (globalState.client === client) globalState.client = undefined;
			activeCtx = undefined;

			ctx.shutdown();
			// In interactive/RPC modes, abort after returning the tool result so Pi skips an
			// unnecessary post-tool LLM call and exits immediately on agent_settled. In print/json
			// mode, let the turn finish naturally so exit code stays 0.
			if (ctx.mode === "tui" || ctx.mode === "rpc") {
				setTimeout(() => {
					try {
						ctx.abort();
					} catch {
						// Runtime may already be shutting down.
					}
				}, 0).unref();
			}

			const reasonSuffix = reason ? ` (${reason})` : "";
			const text = `Shutting down agent ${JSON.stringify(myName)} on bus ${JSON.stringify(myBus)}${reasonSuffix}. Do not call any more tools.`;
			return {
				content: [{ type: "text", text }],
				details: {
					bus: myBus,
					name: myName,
					reason,
					summary: reason ? `shutting down (${reason})` : "shutting down",
				},
			};
		},
	});

	pi.registerCommand("agents", {
		description: "List online Pi agents, rename self, switch bus room, or send a message",
		getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
			const trimmedStart = prefix.trimStart();
			const endsWithSpace = /\s$/.test(prefix);
			const tokens = trimmedStart ? trimmedStart.split(/\s+/) : [];
			const subcommands: AutocompleteItem[] = [
				{ value: "list", label: "list", description: "List online agents on the current bus" },
				{ value: "name", label: "name", description: "Rename this agent on the current bus" },
				{ value: "bus", label: "bus", description: "Switch to another bus room" },
				{ value: "send", label: "send", description: "Send a message to an online peer" },
			];

			if (tokens.length === 0 || (tokens.length === 1 && !endsWithSpace)) {
				const q = (tokens[0] ?? "").toLowerCase();
				const matched = subcommands.filter((item) => item.value.startsWith(q));
				return matched.length > 0 ? matched : null;
			}
			if (tokens[0] === "send" && ((tokens.length === 1 && endsWithSpace) || (tokens.length === 2 && !endsWithSpace))) {
				const client = globalState.client;
				if (!client || client.closed) return null;
				const q = endsWithSpace ? "" : (tokens[1] ?? "").toLowerCase();
				const peers = client
					.listPeers()
					.filter((peer) => peer.name !== client.name)
					.map((peer) => ({
						value: `send ${peer.name}`,
						label: peer.name,
						description: peer.status,
					}));
				const all: AutocompleteItem[] = [
					...peers,
					{ value: "send *", label: "*", description: "Broadcast to all peers" },
				];
				const matched = all.filter((item) => item.label.toLowerCase().includes(q));
				return matched.length > 0 ? matched : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			if (!isSecondary()) activeCtx = ctx;
			const client = isSecondary() ? requireClient() : ensureClient(ctx);
			const trimmed = args.trim();
			if (!trimmed || trimmed === "list") {
				notify(ctx, formatPeerList(client.bus, client.name, client.listPeers(), client.record.parent), "info");
				return;
			}
			const firstSpace = trimmed.search(/\s/);
			const sub = firstSpace < 0 ? trimmed : trimmed.slice(0, firstSpace);
			const rest = firstSpace < 0 ? "" : trimmed.slice(firstSpace).trim();

			if (sub === "name") {
				if (!rest) {
					notify(ctx, `Current agent name: ${client.name} (usage: /agents name <newName>)`, "info");
					return;
				}
				try {
					const { newName: renamed } = renameClient(client, rest);
					notify(ctx, `Agent renamed to ${renamed} (bus: ${client.bus}).`, "info");
				} catch (error) {
					notify(ctx, error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			if (sub === "bus") {
				if (!rest) {
					notify(ctx, `Current bus: ${client.bus} (usage: /agents bus <busName>)`, "info");
					return;
				}
				try {
					const oldName = client.name;
					const oldBus = client.bus;
					const moved = client.switchBus(rest);
					if (moved.name !== oldName || moved.bus !== oldBus) {
						pi.events.emit(AGENT_BUS_RENAMED_CHANNEL, {
							bus: moved.bus,
							oldName,
							newName: moved.name,
						} satisfies AgentBusRenamedEvent);
					}
					notify(ctx, `Switched to bus ${moved.bus} as ${moved.name}.`, "info");
				} catch (error) {
					notify(ctx, error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			if (sub === "send") {
				const split = rest.search(/\s/);
				if (split < 0) {
					notify(ctx, "Usage: /agents send <peer|*> <message>", "error");
					return;
				}
				const to = rest.slice(0, split);
				const message = rest.slice(split).trim();
				if (!message) {
					notify(ctx, "Usage: /agents send <peer|*> <message>", "error");
					return;
				}
				try {
					const result = client.send(to, message);
					if (result.delivered.length === 0) {
						notify(ctx, `No other agents online on bus ${client.bus}.`, "warning");
					} else {
						const compactNote = result.compacting.length > 0 ? ` (compacting, queued: ${result.compacting.join(", ")})` : "";
						notify(ctx, `Sent to ${result.delivered.join(", ")}${compactNote}.`, "info");
					}
				} catch (error) {
					notify(ctx, error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			notify(ctx, "Usage: /agents [list | name <newName> | bus <busName> | send <peer|*> <message>]", "error");
		},
	});
}
