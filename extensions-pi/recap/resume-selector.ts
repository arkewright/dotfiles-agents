/**
 * Recap-enhanced `/resume` session selector:
 * - Preserves Pi's native `/resume` layout, tree/recent/fuzzy sorting, scope/named/path toggles,
 *   search (`re:` regex, `"phrase"`, literal & fuzzy), inline rename, and trash-first delete
 * - Adds `ctrl+o desc (off|on)` option (default `off`) to display session recap descriptions
 * - Indexes recap descriptions in `/resume` search queries
 */

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type KeybindingsManager,
	SessionManager,
	type SessionInfo,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	type Focusable,
	fuzzyMatch,
	getKeybindings,
	Input,
	Key,
	type Keybinding,
	matchesKey,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { getLatestRecap, RecapDescriptionCache, sanitizeDescription, sanitizeSingleLine } from "./recap.ts";

export interface RecapSessionInfo extends SessionInfo {
	description?: string;
}

export type SessionScope = "current" | "all";
export type SortMode = "threaded" | "recent" | "relevance";
export type NameFilter = "all" | "named";

export type ProgressLoader = (
	onProgress?: (loaded: number, total: number, partialSessions?: RecapSessionInfo[]) => void,
	signal?: AbortSignal,
) => Promise<RecapSessionInfo[]>;

function shortenHomePath(p: string): string {
	const home = process.env.HOME || process.env.USERPROFILE || homedir();
	if (!home) return p;
	if (p === home) return "~";
	if (p.startsWith(`${home}/`) || p.startsWith(`${home}\\`)) {
		return `~${p.slice(home.length)}`;
	}
	return p;
}

function getSessionPathKey(p: string): string {
	let resolved = resolve(p);
	try {
		resolved = realpathSync.native ? realpathSync.native(resolved) : realpathSync(resolved);
	} catch {
		// File may not exist yet or was deleted.
	}
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function formatSessionDate(date: Date): string {
	const diffMs = Date.now() - date.getTime();
	const diffMins = Math.floor(diffMs / 60_000);
	const diffHours = Math.floor(diffMs / 3_600_000);
	const diffDays = Math.floor(diffMs / 86_400_000);
	if (diffMins < 1) return "now";
	if (diffMins < 60) return `${diffMins}m`;
	if (diffHours < 24) return `${diffHours}h`;
	if (diffDays < 7) return `${diffDays}d`;
	if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
	if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo`;
	return `${Math.floor(diffDays / 365)}y`;
}

// ============================================================================
// Search & Filtering (extends Pi's session-selector-search with description)
// ============================================================================

const TIER_NAME = 0;
const TIER_DESC = 1;
const TIER_TEXT = 2;
const TIER_FUZZY = 3;
const TIER_WEIGHT = 1_000_000;

interface CachedMessageText {
	source: string;
	lower: string;
	normalized?: string;
}

const messageTextCache = new WeakMap<RecapSessionInfo, CachedMessageText>();

function getMessageText(session: RecapSessionInfo): CachedMessageText {
	let cached = messageTextCache.get(session);
	if (!cached || cached.source !== session.allMessagesText) {
		cached = { source: session.allMessagesText, lower: session.allMessagesText.toLowerCase() };
		messageTextCache.set(session, cached);
	}
	return cached;
}

function getNormalizedMessageText(session: RecapSessionInfo): string {
	const cached = getMessageText(session);
	cached.normalized ??= cached.lower.replace(/\s+/g, " ").trim();
	return cached.normalized;
}

function normalizeWhitespaceLower(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function tierScore(tier: number, score = 0): number {
	return tier * TIER_WEIGHT + score;
}

function matchLiteralToken(session: RecapSessionInfo, value: string): number | undefined {
	const name = session.name?.toLowerCase() ?? "";
	if (name.includes(value)) return tierScore(TIER_NAME, fuzzyMatch(value, name).score);
	const desc = session.description?.toLowerCase() ?? "";
	if (desc.includes(value)) return tierScore(TIER_DESC, fuzzyMatch(value, desc).score);
	if (session.id.toLowerCase().includes(value)) return tierScore(TIER_TEXT);
	if (getMessageText(session).lower.includes(value)) return tierScore(TIER_TEXT);
	if (session.cwd.toLowerCase().includes(value)) return tierScore(TIER_TEXT);
	return undefined;
}

function matchFuzzyToken(session: RecapSessionInfo, value: string): number | undefined {
	const literal = matchLiteralToken(session, value.toLowerCase());
	if (literal !== undefined) return literal;
	let best: number | undefined;
	for (const field of [session.name ?? "", session.description ?? "", session.cwd]) {
		if (!field) continue;
		const m = fuzzyMatch(value, field);
		if (m.matches && (best === undefined || m.score < best)) {
			best = m.score;
		}
	}
	return best === undefined ? undefined : tierScore(TIER_FUZZY, best);
}

function matchPhraseToken(session: RecapSessionInfo, phrase: string): number | undefined {
	const name = normalizeWhitespaceLower(session.name ?? "");
	if (name.includes(phrase)) return tierScore(TIER_NAME, fuzzyMatch(phrase, name).score);
	const desc = normalizeWhitespaceLower(session.description ?? "");
	if (desc.includes(phrase)) return tierScore(TIER_DESC, fuzzyMatch(phrase, desc).score);
	if (session.id.toLowerCase().includes(phrase)) return tierScore(TIER_TEXT);
	if (getNormalizedMessageText(session).includes(phrase)) return tierScore(TIER_TEXT);
	if (normalizeWhitespaceLower(session.cwd).includes(phrase)) return tierScore(TIER_TEXT);
	return undefined;
}

function matchRegex(session: RecapSessionInfo, regex: RegExp): number | undefined {
	if (session.name && regex.test(session.name)) return tierScore(TIER_NAME);
	if (session.description && regex.test(session.description)) return tierScore(TIER_DESC);
	if (regex.test(session.id) || regex.test(session.allMessagesText) || regex.test(session.cwd)) {
		return tierScore(TIER_TEXT);
	}
	return undefined;
}

export function hasSessionName(session: RecapSessionInfo): boolean {
	return Boolean(session.name?.trim());
}

interface ParsedQuery {
	mode: "tokens" | "regex";
	tokens: Array<{ kind: "fuzzy" | "phrase"; value: string }>;
	regex: RegExp | null;
	error?: string;
}

export function parseSearchQuery(query: string): ParsedQuery {
	const trimmed = query.trim();
	if (!trimmed) return { mode: "tokens", tokens: [], regex: null };

	if (trimmed.startsWith("re:")) {
		const pattern = trimmed.slice(3).trim();
		if (!pattern) return { mode: "regex", tokens: [], regex: null, error: "Empty regex" };
		try {
			return { mode: "regex", tokens: [], regex: new RegExp(pattern, "i") };
		} catch (err) {
			return {
				mode: "regex",
				tokens: [],
				regex: null,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	const tokens: Array<{ kind: "fuzzy" | "phrase"; value: string }> = [];
	let buf = "";
	let inQuote = false;
	let hadUnclosedQuote = false;
	const flush = (kind: "fuzzy" | "phrase") => {
		const v = buf.trim();
		buf = "";
		if (v) tokens.push({ kind, value: v });
	};

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i]!;
		if (ch === '"') {
			if (inQuote) {
				flush("phrase");
				inQuote = false;
			} else {
				flush("fuzzy");
				inQuote = true;
			}
			continue;
		}
		if (!inQuote && /\s/.test(ch)) {
			flush("fuzzy");
			continue;
		}
		buf += ch;
	}
	if (inQuote) hadUnclosedQuote = true;
	if (hadUnclosedQuote) {
		return {
			mode: "tokens",
			tokens: trimmed
				.split(/\s+/)
				.map((t) => t.trim())
				.filter((t) => t.length > 0)
				.map((t) => ({ kind: "fuzzy" as const, value: t })),
			regex: null,
		};
	}
	flush("fuzzy");
	return { mode: "tokens", tokens, regex: null };
}

export function filterAndSortSessions(
	sessions: readonly RecapSessionInfo[],
	query: string,
	sortMode: SortMode,
	nameFilter: NameFilter = "all",
): RecapSessionInfo[] {
	const nameFiltered =
		nameFilter === "all" ? [...sessions] : sessions.filter((session) => hasSessionName(session));
	const trimmed = query.trim();
	if (!trimmed) return nameFiltered;

	const parsed = parseSearchQuery(query);
	if (parsed.error) return [];

	const matchOne = (session: RecapSessionInfo): { matches: boolean; score: number } => {
		if (parsed.mode === "regex") {
			if (!parsed.regex) return { matches: false, score: 0 };
			const score = matchRegex(session, parsed.regex);
			return score === undefined ? { matches: false, score: 0 } : { matches: true, score };
		}
		let total = 0;
		for (const token of parsed.tokens) {
			let score: number | undefined;
			if (token.kind === "phrase") {
				const phrase = normalizeWhitespaceLower(token.value);
				if (!phrase) continue;
				score = matchPhraseToken(session, phrase);
			} else {
				score = matchFuzzyToken(session, token.value);
			}
			if (score === undefined) return { matches: false, score: 0 };
			total += score;
		}
		return { matches: true, score: total };
	};

	if (sortMode === "recent") {
		return nameFiltered.filter((s) => matchOne(s).matches);
	}

	const scored: Array<{ session: RecapSessionInfo; score: number }> = [];
	for (const session of nameFiltered) {
		const res = matchOne(session);
		if (res.matches) scored.push({ session, score: res.score });
	}
	scored.sort((a, b) => {
		if (a.score !== b.score) return a.score - b.score;
		return b.session.modified.getTime() - a.session.modified.getTime();
	});
	return scored.map((r) => r.session);
}

// ============================================================================
// Tree Construction
// ============================================================================

interface SessionTreeNode {
	session: RecapSessionInfo;
	children: SessionTreeNode[];
	latestActivity: number;
}

interface FlatSessionRow {
	session: RecapSessionInfo;
	depth: number;
	isLast: boolean;
	hasChildren: boolean;
	ancestorContinues: boolean[];
}

function buildSessionTree(sessions: readonly RecapSessionInfo[]): SessionTreeNode[] {
	const byPath = new Map<string, SessionTreeNode>();
	for (const session of sessions) {
		byPath.set(getSessionPathKey(session.path), {
			session,
			children: [],
			latestActivity: session.modified.getTime(),
		});
	}

	const roots: SessionTreeNode[] = [];
	for (const session of sessions) {
		const node = byPath.get(getSessionPathKey(session.path))!;
		const parentKey = session.parentSessionPath ? getSessionPathKey(session.parentSessionPath) : undefined;
		const parent = parentKey ? byPath.get(parentKey) : undefined;
		if (parent && parent !== node) {
			parent.children.push(node);
		} else {
			roots.push(node);
		}
	}

	const updateLatest = (node: SessionTreeNode): number => {
		let latest = node.session.modified.getTime();
		for (const child of node.children) {
			latest = Math.max(latest, updateLatest(child));
		}
		node.latestActivity = latest;
		return latest;
	};
	for (const root of roots) updateLatest(root);

	const sortNodes = (nodes: SessionTreeNode[]) => {
		nodes.sort((a, b) => b.latestActivity - a.latestActivity);
		for (const node of nodes) sortNodes(node.children);
	};
	sortNodes(roots);
	return roots;
}

function flattenSessionTree(roots: readonly SessionTreeNode[]): FlatSessionRow[] {
	const result: FlatSessionRow[] = [];
	const walk = (node: SessionTreeNode, depth: number, ancestorContinues: boolean[], isLast: boolean) => {
		result.push({
			session: node.session,
			depth,
			isLast,
			hasChildren: node.children.length > 0,
			ancestorContinues,
		});
		for (let i = 0; i < node.children.length; i++) {
			const childIsLast = i === node.children.length - 1;
			const continues = depth > 0 ? !isLast : false;
			walk(node.children[i]!, depth + 1, [...ancestorContinues, continues], childIsLast);
		}
	};
	for (let i = 0; i < roots.length; i++) {
		walk(roots[i]!, 0, [], i === roots.length - 1);
	}
	return result;
}

// ============================================================================
// Keybinding Hint Helpers (using the host's KeybindingsManager + Theme)
// ============================================================================

function formatKeyText(keybindings: KeybindingsManager, binding: Keybinding, fallback: string): string {
	try {
		const keys = keybindings.getKeys(binding);
		if (Array.isArray(keys) && keys.length > 0 && keys[0]) {
			return keys.join("/");
		}
	} catch {
		// Fall back when using a minimal test keybindings stub.
	}
	return fallback;
}

function formatKeyHint(
	theme: Theme,
	keybindings: KeybindingsManager,
	binding: Keybinding,
	fallbackKey: string,
	description: string,
): string {
	const key = formatKeyText(keybindings, binding, fallbackKey);
	return `${theme.fg("dim", key)} ${theme.fg("muted", description)}`;
}

// ============================================================================
// Delete Helper
// ============================================================================

async function deleteSessionFile(
	sessionPath: string,
): Promise<{ ok: boolean; method: "trash" | "unlink"; error?: string }> {
	const trashArgs = sessionPath.startsWith("-") ? ["--", sessionPath] : [sessionPath];
	const trashResult = spawnSync("trash", trashArgs, { encoding: "utf-8" });
	if (trashResult.status === 0 || !existsSync(sessionPath)) {
		return { ok: true, method: "trash" };
	}
	try {
		await unlink(sessionPath);
		return { ok: true, method: "unlink" };
	} catch (err) {
		const unlinkError = err instanceof Error ? err.message : String(err);
		return { ok: false, method: "unlink", error: unlinkError };
	}
}

// ============================================================================
// UI Components
// ============================================================================

class RecapSelectorHeader {
	private scope: SessionScope;
	private sortMode: SortMode;
	private nameFilter: NameFilter;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly requestRender: () => void;
	private loading = false;
	private loadProgress: { loaded: number; total: number } | null = null;
	private showPath = false;
	private showDescription = false;
	private confirmingDeletePath: string | null = null;
	private statusMessage: { type: "info" | "error"; message: string } | null = null;
	private statusTimeout: ReturnType<typeof setTimeout> | null = null;
	private showRenameHint = false;

	constructor(
		scope: SessionScope,
		sortMode: SortMode,
		nameFilter: NameFilter,
		theme: Theme,
		keybindings: KeybindingsManager,
		requestRender: () => void,
	) {
		this.scope = scope;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.theme = theme;
		this.keybindings = keybindings;
		this.requestRender = requestRender;
	}

	setScope(scope: SessionScope): void {
		this.scope = scope;
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
	}

	setLoading(loading: boolean): void {
		this.loading = loading;
		this.loadProgress = null;
	}

	setProgress(loaded: number, total: number): void {
		this.loadProgress = { loaded, total };
	}

	setShowPath(showPath: boolean): void {
		this.showPath = showPath;
	}

	setShowDescription(showDescription: boolean): void {
		this.showDescription = showDescription;
	}

	setShowRenameHint(show: boolean): void {
		this.showRenameHint = show;
	}

	setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
	}

	clearStatusTimeout(): void {
		if (!this.statusTimeout) return;
		clearTimeout(this.statusTimeout);
		this.statusTimeout = null;
	}

	setStatusMessage(msg: { type: "info" | "error"; message: string } | null, autoHideMs?: number): void {
		this.clearStatusTimeout();
		this.statusMessage = msg;
		if (!msg || !autoHideMs) return;
		this.statusTimeout = setTimeout(() => {
			this.statusMessage = null;
			this.statusTimeout = null;
			this.requestRender();
		}, autoHideMs);
		this.statusTimeout.unref?.();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.theme;
		const kb = this.keybindings;
		const title = this.scope === "current" ? "Resume Session (Current Folder)" : "Resume Session (All)";
		const leftText = theme.bold(title);
		const sortLabel = this.sortMode === "threaded" ? "Threaded" : this.sortMode === "recent" ? "Recent" : "Fuzzy";
		const sortText = theme.fg("muted", "Sort: ") + theme.fg("accent", sortLabel);
		const nameLabel = this.nameFilter === "all" ? "All" : "Named";
		const nameText = theme.fg("muted", "Name: ") + theme.fg("accent", nameLabel);

		let scopeText: string;
		if (this.loading) {
			const progressText = this.loadProgress ? `${this.loadProgress.loaded}/${this.loadProgress.total}` : "...";
			scopeText = `${theme.fg("muted", "○ Current Folder | ")}${theme.fg("accent", `Loading ${progressText}`)}`;
		} else if (this.scope === "current") {
			scopeText = `${theme.fg("accent", "◉ Current Folder")}${theme.fg("muted", " | ○ All")}`;
		} else {
			scopeText = `${theme.fg("muted", "○ Current Folder | ")}${theme.fg("accent", "◉ All")}`;
		}

		const rightText = truncateToWidth(`${scopeText}  ${nameText}  ${sortText}`, width, "");
		const availableLeft = Math.max(0, width - visibleWidth(rightText) - 1);
		const left = truncateToWidth(leftText, availableLeft, "");
		const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(rightText));

		let hintLine1: string;
		let hintLine2: string;
		if (this.confirmingDeletePath !== null) {
			const confirmHint = `Delete session? ${formatKeyHint(theme, kb, "tui.select.confirm", "enter", "confirm")} · ${formatKeyHint(theme, kb, "tui.select.cancel", "esc", "cancel")}`;
			hintLine1 = theme.fg("error", truncateToWidth(confirmHint, width, "…"));
			hintLine2 = "";
		} else if (this.statusMessage) {
			const color = this.statusMessage.type === "error" ? "error" : "accent";
			hintLine1 = theme.fg(color, truncateToWidth(this.statusMessage.message, width, "…"));
			hintLine2 = "";
		} else {
			const pathState = this.showPath ? "(on)" : "(off)";
			const descState = this.showDescription ? "(on)" : "(off)";
			const sep = theme.fg("muted", " · ");
			const hint1 =
				formatKeyHint(theme, kb, "tui.input.tab", "tab", "scope") +
				sep +
				theme.fg("muted", 're:<pattern> regex · "phrase" exact');
			const hint2Parts = [
				formatKeyHint(theme, kb, "app.session.toggleSort", "ctrl+s", "sort"),
				formatKeyHint(theme, kb, "app.session.toggleNamedFilter", "ctrl+n", "named"),
				formatKeyHint(theme, kb, "app.session.delete", "ctrl+d", "delete"),
				formatKeyHint(theme, kb, "app.session.togglePath", "ctrl+p", `path ${pathState}`),
				formatKeyHint(theme, kb, "app.tools.expand", "ctrl+o", `desc ${descState}`),
			];
			if (this.showRenameHint) {
				hint2Parts.push(formatKeyHint(theme, kb, "app.session.rename", "ctrl+r", "rename"));
			}
			hintLine1 = truncateToWidth(hint1, width, "…");
			hintLine2 = truncateToWidth(hint2Parts.join(sep), width, "…");
		}
		return [`${left}${" ".repeat(spacing)}${rightText}`, hintLine1, hintLine2];
	}
}

export class RecapSessionList implements Focusable {
	private allSessions: RecapSessionInfo[] = [];
	private filteredSessions: FlatSessionRow[] = [];
	private selectedIndex = 0;
	private selectionTouched = false;
	private pendingSelectedPath: string | undefined;
	readonly searchInput: Input;
	private showCwd = false;
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private showPath = false;
	private showDescription = false; // Default off
	private confirmingDeletePath: string | null = null;
	private readonly currentSessionPathKey: string | undefined;
	private readonly getTerminalRows?: () => number | undefined;
	private lastRenderedItemCount: number | undefined;

	onSelect?: (sessionPath: string) => void;
	onCancel?: () => void;
	onToggleScope?: () => void;
	onToggleSort?: () => void;
	onToggleNameFilter?: () => void;
	onTogglePath?: (showPath: boolean) => void;
	onToggleDescription?: (showDescription: boolean) => void;
	onDeleteConfirmationChange?: (path: string | null) => void;
	onDeleteSession?: (sessionPath: string) => Promise<void>;
	onRenameSession?: (sessionPath: string) => void;
	onError?: (message: string) => void;

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		sessions: RecapSessionInfo[],
		showCwd: boolean,
		sortMode: SortMode,
		nameFilter: NameFilter,
		theme: Theme,
		keybindings: KeybindingsManager,
		currentSessionFilePath?: string,
		getTerminalRows?: () => number | undefined,
	) {
		this.allSessions = sessions;
		this.searchInput = new Input();
		this.showCwd = showCwd;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.theme = theme;
		this.keybindings = keybindings;
		this.currentSessionPathKey = currentSessionFilePath ? getSessionPathKey(currentSessionFilePath) : undefined;
		this.getTerminalRows = getTerminalRows;
		this.filterSessions("");

		this.searchInput.onSubmit = () => {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected) {
				this.onSelect?.(selected.session.path);
			}
		};
	}

	get isShowingDescription(): boolean {
		return this.showDescription;
	}

	setShowDescription(show: boolean): void {
		this.showDescription = show;
		this.lastRenderedItemCount = undefined;
		this.onToggleDescription?.(this.showDescription);
	}

	getSelectedSessionPath(): string | undefined {
		return this.filteredSessions[this.selectedIndex]?.session.path;
	}

	private get pageStep(): number {
		if (!this.showDescription) return 10;
		return Math.max(1, this.lastRenderedItemCount ?? 6);
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
		this.filterSessions(this.searchInput.getValue());
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
		this.filterSessions(this.searchInput.getValue());
	}

	setSessions(sessions: RecapSessionInfo[], showCwd: boolean, partial = false): void {
		const pendingPath = this.selectionTouched ? this.pendingSelectedPath : undefined;
		const selectedPath = this.selectionTouched ? (pendingPath ?? this.getSelectedSessionPath()) : undefined;
		this.allSessions = sessions;
		this.showCwd = showCwd;
		this.filterSessions(this.searchInput.getValue());

		if (!this.selectionTouched) {
			this.selectedIndex = 0;
		} else if (selectedPath) {
			const idx = this.filteredSessions.findIndex((node) => node.session.path === selectedPath);
			if (idx >= 0) {
				this.selectedIndex = idx;
				this.pendingSelectedPath = undefined;
			} else if (partial) {
				this.pendingSelectedPath = selectedPath;
			} else {
				this.pendingSelectedPath = undefined;
			}
		}
	}

	filterSessions(query: string): void {
		const trimmed = query.trim();
		const nameFiltered =
			this.nameFilter === "all"
				? this.allSessions
				: this.allSessions.filter((session) => hasSessionName(session));

		if (this.sortMode === "threaded" && !trimmed) {
			const roots = buildSessionTree(nameFiltered);
			this.filteredSessions = flattenSessionTree(roots);
		} else {
			const filtered = filterAndSortSessions(nameFiltered, query, this.sortMode, "all");
			this.filteredSessions = filtered.map((session) => ({
				session,
				depth: 0,
				isLast: true,
				hasChildren: false,
				ancestorContinues: [],
			}));
		}
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredSessions.length - 1));
	}

	private isCurrentSessionPath(path: string): boolean {
		if (!this.currentSessionPathKey) return false;
		return getSessionPathKey(path) === this.currentSessionPathKey;
	}

	private setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
		this.onDeleteConfirmationChange?.(path);
	}

	private startDeleteConfirmationForSelectedSession(): void {
		const selected = this.filteredSessions[this.selectedIndex];
		if (!selected) return;
		if (this.isCurrentSessionPath(selected.session.path)) {
			this.onError?.("Cannot delete the currently active session");
			return;
		}
		this.setConfirmingDeletePath(selected.session.path);
	}

	private buildTreePrefix(node: FlatSessionRow): string {
		if (node.depth === 0) return "";
		const parts = node.ancestorContinues.map((continues) => (continues ? "│  " : "   "));
		const branch = node.isLast ? "└─ " : "├─ ";
		return parts.join("") + branch;
	}

	private buildDescriptionTreePrefix(node: FlatSessionRow): string {
		if (node.depth === 0) {
			return node.hasChildren ? "│  " : "";
		}
		const parts = node.ancestorContinues.map((continues) => (continues ? "│  " : "   "));
		const ownContinuation = !node.isLast ? "│  " : node.hasChildren ? "   │  " : "   ";
		return parts.join("") + ownContinuation;
	}

	private renderSessionItem(index: number, width: number, maxDescLines: number): string[] {
		const theme = this.theme;
		const node = this.filteredSessions[index]!;
		const session = node.session;
		const isSelected = index === this.selectedIndex;
		const isConfirmingDelete = session.path === this.confirmingDeletePath;
		const isCurrent = this.isCurrentSessionPath(session.path);

		const prefix = this.buildTreePrefix(node);
		const hasName = Boolean(session.name);
		const displayText = session.name ?? session.firstMessage;
		const normalizedMessage = sanitizeSingleLine(displayText);

		const age = formatSessionDate(session.modified);
		const msgCount = String(session.messageCount);
		let rightPart = `${msgCount} ${age}`;
		if (this.showCwd && session.cwd) {
			rightPart = `${shortenHomePath(session.cwd)} ${rightPart}`;
		}
		if (this.showPath) {
			rightPart = `${shortenHomePath(session.path)} ${rightPart}`;
		}

		const cursor = isSelected ? theme.fg("accent", "› ") : "  ";
		const prefixWidth = visibleWidth(prefix);
		const rightWidth = visibleWidth(rightPart) + 2;
		const availableForMsg = width - 2 - prefixWidth - rightWidth;
		const truncatedMsg = truncateToWidth(normalizedMessage, Math.max(10, availableForMsg), "…");

		let styledMsg = truncatedMsg;
		if (isConfirmingDelete) {
			styledMsg = theme.fg("error", truncatedMsg);
		} else if (isCurrent) {
			styledMsg = theme.fg("accent", truncatedMsg);
		} else if (hasName) {
			styledMsg = theme.fg("warning", truncatedMsg);
		}
		if (isSelected) {
			styledMsg = theme.bold(styledMsg);
		}

		const leftPart = cursor + theme.fg("dim", prefix) + styledMsg;
		const leftWidth = visibleWidth(leftPart);
		const spacing = Math.max(1, width - leftWidth - visibleWidth(rightPart));
		const styledRight = theme.fg(isConfirmingDelete ? "error" : "dim", rightPart);
		let titleLine = leftPart + " ".repeat(spacing) + styledRight;
		if (isSelected) {
			titleLine = theme.bg("selectedBg", titleLine);
		}

		const itemLines = [truncateToWidth(titleLine, width)];

		if (this.showDescription && session.description) {
			const cleanDesc = sanitizeDescription(session.description);
			if (cleanDesc) {
				const descTreePrefix = this.buildDescriptionTreePrefix(node);
				const prefixText = "  " + (descTreePrefix ? theme.fg("dim", descTreePrefix) : "");
				const indentWidth = 2 + visibleWidth(descTreePrefix);

				if (indentWidth >= width) {
					const narrowLine = isSelected ? theme.bg("selectedBg", prefixText) : prefixText;
					itemLines.push(truncateToWidth(narrowLine, width, ""));
				} else {
					const rightMargin = width - indentWidth > 6 ? 2 : 0;
					const availableForDesc = Math.max(1, width - indentWidth - rightMargin);
					let wrappedLines = wrapTextWithAnsi(cleanDesc, availableForDesc);
					if (wrappedLines.length > maxDescLines) {
						const capped = wrappedLines.slice(0, maxDescLines);
						const lastIdx = maxDescLines - 1;
						capped[lastIdx] = truncateToWidth(`${capped[lastIdx] ?? ""}…`, availableForDesc, "…");
						wrappedLines = capped;
					}
					for (const rawLine of wrappedLines) {
						const fitted =
							visibleWidth(rawLine) > availableForDesc
								? truncateToWidth(rawLine, availableForDesc, "…")
								: rawLine;
						const descLeft = prefixText + theme.fg("muted", fitted);
						const descPad = " ".repeat(Math.max(0, width - visibleWidth(descLeft)));
						let descLine = descLeft + descPad;
						if (isSelected) {
							descLine = theme.bg("selectedBg", descLine);
						}
						itemLines.push(truncateToWidth(descLine, width, ""));
					}
				}
			}
		}

		return itemLines;
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (width <= 0) return [];
		const theme = this.theme;
		const kb = this.keybindings;
		const lines: string[] = [];
		lines.push(...this.searchInput.render(width));
		lines.push("");

		if (this.filteredSessions.length === 0) {
			let emptyMessage: string;
			if (this.nameFilter === "named") {
				const toggleKey = formatKeyText(kb, "app.session.toggleNamedFilter", "ctrl+n");
				const tabKey = formatKeyText(kb, "tui.input.tab", "tab");
				emptyMessage = this.showCwd
					? `  No named sessions found. Press ${toggleKey} to show all.`
					: `  No named sessions in current folder. Press ${toggleKey} to show all, or ${tabKey} to view all.`;
			} else if (this.showCwd) {
				emptyMessage = "  No sessions found";
			} else {
				const tabKey = formatKeyText(kb, "tui.input.tab", "tab");
				emptyMessage = `  No sessions in current folder. Press ${tabKey} to view all.`;
			}
			lines.push(theme.fg("muted", truncateToWidth(emptyMessage, width, "…")));
			return lines;
		}

		const total = this.filteredSessions.length;
		let startIndex: number;
		let endIndex: number;

		if (!this.showDescription) {
			const maxVis = 10;
			startIndex = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVis / 2), total - maxVis));
			endIndex = Math.min(startIndex + maxVis, total);
			this.lastRenderedItemCount = endIndex - startIndex;
			for (let i = startIndex; i < endIndex; i++) {
				lines.push(...this.renderSessionItem(i, width, 1));
			}
		} else {
			const rawRows = this.getTerminalRows?.();
			const terminalRows =
				typeof rawRows === "number" && Number.isFinite(rawRows) && rawRows > 0 ? Math.floor(rawRows) : 34;
			// Selector borders, spacers, 3-line header, search input, blank separator, and scroll indicator take ~12 rows.
			const lineBudget = Math.max(12, terminalRows - 12);
			const maxDescLines = Math.max(8, lineBudget - 2);
			const renderedCache = new Map<number, string[]>();
			const getItemLines = (idx: number): string[] => {
				let cached = renderedCache.get(idx);
				if (!cached) {
					cached = this.renderSessionItem(idx, width, maxDescLines);
					renderedCache.set(idx, cached);
				}
				return cached;
			};

			const sel = Math.min(Math.max(0, this.selectedIndex), total - 1);
			startIndex = sel;
			endIndex = sel + 1;
			let usedLines = getItemLines(sel).length;
			let canExpandUp = startIndex > 0;
			let canExpandDown = endIndex < total;
			let preferUp = true;

			while (canExpandUp || canExpandDown) {
				const goUp = canExpandUp && (preferUp || !canExpandDown);
				if (goUp) {
					const candidate = getItemLines(startIndex - 1);
					if (usedLines + candidate.length <= lineBudget) {
						startIndex--;
						usedLines += candidate.length;
						canExpandUp = startIndex > 0;
					} else {
						canExpandUp = false;
					}
					preferUp = false;
				} else {
					const candidate = getItemLines(endIndex);
					if (usedLines + candidate.length <= lineBudget) {
						endIndex++;
						usedLines += candidate.length;
						canExpandDown = endIndex < total;
					} else {
						canExpandDown = false;
					}
					preferUp = true;
				}
			}

			this.lastRenderedItemCount = endIndex - startIndex;
			for (let i = startIndex; i < endIndex; i++) {
				lines.push(...getItemLines(i));
			}
		}

		if (startIndex > 0 || endIndex < total) {
			const scrollText = `  (${this.selectedIndex + 1}/${total})`;
			lines.push(theme.fg("muted", truncateToWidth(scrollText, width, "")));
		}

		return lines;
	}

	private matchesBinding(keyData: string, binding: Keybinding): boolean {
		try {
			if (typeof this.keybindings?.matches === "function" && this.keybindings.matches(keyData, binding)) {
				return true;
			}
		} catch {
			// Ignore stub keybindings errors.
		}
		try {
			const globalKb = getKeybindings();
			if (typeof globalKb?.matches === "function" && globalKb.matches(keyData, binding)) {
				return true;
			}
		} catch {
			// Ignore uninitialized global keybindings.
		}
		return false;
	}

	handleInput(keyData: string): void {
		if (this.confirmingDeletePath !== null) {
			if (this.matchesBinding(keyData, "tui.select.confirm") || matchesKey(keyData, Key.enter)) {
				const pathToDelete = this.confirmingDeletePath;
				this.setConfirmingDeletePath(null);
				void this.onDeleteSession?.(pathToDelete);
				return;
			}
			if (this.matchesBinding(keyData, "tui.select.cancel") || matchesKey(keyData, Key.escape)) {
				this.setConfirmingDeletePath(null);
				return;
			}
			return;
		}

		if (this.matchesBinding(keyData, "tui.input.tab") || matchesKey(keyData, Key.tab)) {
			this.onToggleScope?.();
			return;
		}
		if (this.matchesBinding(keyData, "app.session.toggleSort") || matchesKey(keyData, Key.ctrl("s"))) {
			this.onToggleSort?.();
			return;
		}
		if (this.matchesBinding(keyData, "app.session.toggleNamedFilter") || matchesKey(keyData, Key.ctrl("n"))) {
			this.onToggleNameFilter?.();
			return;
		}
		if (this.matchesBinding(keyData, "app.session.togglePath") || matchesKey(keyData, Key.ctrl("p"))) {
			this.showPath = !this.showPath;
			this.onTogglePath?.(this.showPath);
			return;
		}
		if (this.matchesBinding(keyData, "app.tools.expand") || matchesKey(keyData, Key.ctrl("o"))) {
			this.setShowDescription(!this.showDescription);
			return;
		}
		if (this.matchesBinding(keyData, "app.session.delete") || matchesKey(keyData, Key.ctrl("d"))) {
			this.startDeleteConfirmationForSelectedSession();
			return;
		}
		if (this.matchesBinding(keyData, "app.session.rename") || matchesKey(keyData, Key.ctrl("r"))) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected) {
				this.onRenameSession?.(selected.session.path);
			}
			return;
		}
		if (this.matchesBinding(keyData, "app.session.deleteNoninvasive")) {
			if (this.searchInput.getValue().length > 0) {
				this.handleSearchInput(keyData);
				return;
			}
			this.startDeleteConfirmationForSelectedSession();
			return;
		}

		this.selectionTouched = true;
		this.pendingSelectedPath = undefined;

		if (this.matchesBinding(keyData, "tui.select.up") || matchesKey(keyData, Key.up)) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		} else if (this.matchesBinding(keyData, "tui.select.down") || matchesKey(keyData, Key.down)) {
			this.selectedIndex = Math.min(Math.max(0, this.filteredSessions.length - 1), this.selectedIndex + 1);
		} else if (this.matchesBinding(keyData, "tui.select.pageUp") || matchesKey(keyData, Key.pageUp)) {
			this.selectedIndex = Math.max(0, this.selectedIndex - this.pageStep);
		} else if (this.matchesBinding(keyData, "tui.select.pageDown") || matchesKey(keyData, Key.pageDown)) {
			this.selectedIndex = Math.min(
				Math.max(0, this.filteredSessions.length - 1),
				this.selectedIndex + this.pageStep,
			);
		} else if (this.matchesBinding(keyData, "tui.select.confirm") || matchesKey(keyData, Key.enter)) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected) {
				this.onSelect?.(selected.session.path);
			}
		} else if (this.matchesBinding(keyData, "tui.select.cancel") || matchesKey(keyData, Key.escape)) {
			this.onCancel?.();
		} else {
			this.handleSearchInput(keyData);
		}
	}

	private handleSearchInput(keyData: string): void {
		const previousQuery = this.searchInput.getValue();
		this.searchInput.handleInput(keyData);
		const query = this.searchInput.getValue();
		if (query === previousQuery) return;
		this.filterSessions(query);
		if (!query.trim()) return;
		this.selectedIndex = 0;
		this.selectionTouched = false;
		this.pendingSelectedPath = undefined;
	}
}

export interface RecapSessionSelectorOptions {
	theme: Theme;
	keybindings: KeybindingsManager;
	currentSessionFilePath?: string;
	renameSession?: (sessionFilePath: string, nextName: string) => Promise<void>;
	showRenameHint?: boolean;
	getTerminalRows?: () => number | undefined;
}

export class RecapSessionSelectorComponent extends Container implements Focusable {
	private readonly sessionList: RecapSessionList;
	private readonly header: RecapSelectorHeader;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private scope: SessionScope = "current";
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private currentSessions: RecapSessionInfo[] | null = null;
	private allSessions: RecapSessionInfo[] | null = null;
	private readonly currentSessionsLoader: ProgressLoader;
	private readonly allSessionsLoader: ProgressLoader;
	private readonly requestRender: () => void;
	private readonly renameSession?: (sessionFilePath: string, nextName: string) => Promise<void>;
	private currentLoad: AbortController | null = null;
	private allLoad: AbortController | null = null;
	private mode: "list" | "rename" = "list";
	private readonly renameInput = new Input();
	private renameTargetPath: string | null = null;
	private disposed = false;

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.sessionList.focused = value;
		this.renameInput.focused = value;
		if (value && this.mode === "rename") {
			this.renameInput.focused = true;
		}
	}

	get capturesViewportInput(): boolean {
		return this.mode !== "rename";
	}

	constructor(
		currentSessionsLoader: ProgressLoader,
		allSessionsLoader: ProgressLoader,
		onSelect: (sessionPath: string) => void,
		onCancel: () => void,
		requestRender: () => void,
		options: RecapSessionSelectorOptions,
	) {
		super();
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.currentSessionsLoader = currentSessionsLoader;
		this.allSessionsLoader = allSessionsLoader;
		this.requestRender = requestRender;
		this.renameSession = options.renameSession;

		this.header = new RecapSelectorHeader(
			this.scope,
			this.sortMode,
			this.nameFilter,
			this.theme,
			this.keybindings,
			this.requestRender,
		);
		this.header.setShowRenameHint(options.showRenameHint ?? Boolean(this.renameSession));

		this.sessionList = new RecapSessionList(
			[],
			false,
			this.sortMode,
			this.nameFilter,
			this.theme,
			this.keybindings,
			options.currentSessionFilePath,
			options.getTerminalRows,
		);
		this.buildBaseLayout(this.sessionList);

		this.renameInput.onSubmit = (value) => {
			void this.confirmRename(value);
		};

		const clearStatus = () => this.header.setStatusMessage(null);
		this.sessionList.onSelect = (sessionPath) => {
			clearStatus();
			this.cancelLoads();
			onSelect(sessionPath);
		};
		this.sessionList.onCancel = () => {
			clearStatus();
			this.cancelLoads();
			onCancel();
		};
		this.sessionList.onToggleScope = () => this.toggleScope();
		this.sessionList.onToggleSort = () => this.toggleSortMode();
		this.sessionList.onToggleNameFilter = () => this.toggleNameFilter();
		this.sessionList.onTogglePath = (showPath) => {
			this.header.setShowPath(showPath);
			this.requestRender();
		};
		this.sessionList.onToggleDescription = (showDescription) => {
			this.header.setShowDescription(showDescription);
			this.requestRender();
		};
		this.sessionList.onDeleteConfirmationChange = (path) => {
			this.header.setConfirmingDeletePath(path);
			this.requestRender();
		};
		this.sessionList.onError = (msg) => {
			this.header.setStatusMessage({ type: "error", message: msg }, 3000);
			this.requestRender();
		};
		this.sessionList.onRenameSession = (sessionPath) => {
			if (!this.renameSession) return;
			if (this.scope === "current" ? this.currentLoad : this.allLoad) return;
			const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
			const session = sessions.find((s) => s.path === sessionPath);
			this.enterRenameMode(sessionPath, session?.name);
		};
		this.sessionList.onDeleteSession = async (sessionPath) => {
			if (this.disposed) return;
			const result = await deleteSessionFile(sessionPath);
			if (this.disposed) return;
			if (result.ok) {
				if (this.currentSessions) {
					this.currentSessions = this.currentSessions.filter((s) => s.path !== sessionPath);
				}
				if (this.allSessions) {
					this.allSessions = this.allSessions.filter((s) => s.path !== sessionPath);
				}
				const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
				this.sessionList.setSessions(sessions, this.scope === "all");
				const msg = result.method === "trash" ? "Session moved to trash" : "Session deleted";
				this.header.setStatusMessage({ type: "info", message: msg }, 2000);
				await this.refreshSessionsAfterMutation();
			} else {
				this.header.setStatusMessage(
					{ type: "error", message: `Failed to delete: ${result.error ?? "Unknown error"}` },
					3000,
				);
			}
			if (!this.disposed) this.requestRender();
		};

		void this.loadScope("current");
	}

	getSessionList(): RecapSessionList {
		return this.sessionList;
	}

	dispose(): void {
		this.disposed = true;
		this.header.clearStatusTimeout();
		this.cancelLoads();
	}

	handleInput(data: string): void {
		if (this.mode === "rename") {
			let isCancel = matchesKey(data, Key.escape);
			if (!isCancel) {
				try {
					isCancel =
						(typeof this.keybindings?.matches === "function" &&
							this.keybindings.matches(data, "tui.select.cancel")) ||
						Boolean(getKeybindings()?.matches?.(data, "tui.select.cancel"));
				} catch {
					// Ignore stub keybindings errors.
				}
			}
			if (isCancel) {
				this.exitRenameMode();
				return;
			}
			this.renameInput.handleInput(data);
			return;
		}
		this.sessionList.handleInput(data);
	}

	private buildBaseLayout(content: Container | RecapSessionList, options?: { showHeader?: boolean }): void {
		this.clear();
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => this.theme.fg("accent", s)));
		this.addChild(new Spacer(1));
		if (options?.showHeader ?? true) {
			this.addChild(this.header);
			this.addChild(new Spacer(1));
		}
		this.addChild(content);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => this.theme.fg("accent", s)));
	}

	private enterRenameMode(sessionPath: string, currentName?: string): void {
		this.mode = "rename";
		this.renameTargetPath = sessionPath;
		this.renameInput.setValue(currentName ?? "");
		this.renameInput.focused = true;

		const submitKey = formatKeyText(this.keybindings, "tui.input.submit", "enter");
		const cancelKey = formatKeyText(this.keybindings, "tui.select.cancel", "esc");
		const panel = new Container();
		panel.addChild(new Text(this.theme.bold("Rename Session"), 1, 0));
		panel.addChild(new Spacer(1));
		panel.addChild(this.renameInput);
		panel.addChild(new Spacer(1));
		panel.addChild(new Text(this.theme.fg("muted", `${submitKey} to save · ${cancelKey} to cancel`), 1, 0));
		this.buildBaseLayout(panel, { showHeader: false });
		this.requestRender();
	}

	private exitRenameMode(): void {
		this.mode = "list";
		this.renameTargetPath = null;
		this.buildBaseLayout(this.sessionList);
		this.requestRender();
	}

	private async confirmRename(value: string): Promise<void> {
		if (this.disposed) return;
		const next = value.trim();
		if (!next) return;
		const target = this.renameTargetPath;
		const renameSession = this.renameSession;
		if (!target || !renameSession) {
			this.exitRenameMode();
			return;
		}
		try {
			await renameSession(target, next);
			if (!this.disposed) {
				await this.refreshSessionsAfterMutation();
			}
		} finally {
			if (!this.disposed) {
				this.exitRenameMode();
			}
		}
	}

	private cancelLoads(): void {
		if (this.currentLoad) {
			this.currentLoad.abort();
			this.currentLoad = null;
			this.currentSessions = null;
		}
		if (this.allLoad) {
			this.allLoad.abort();
			this.allLoad = null;
			this.allSessions = null;
		}
	}

	private async loadScope(scope: SessionScope): Promise<void> {
		if (this.disposed) return;
		if (scope === "current" ? this.currentLoad : this.allLoad) return;
		const showCwd = scope === "all";
		const controller = new AbortController();
		if (scope === "current") {
			this.currentLoad = controller;
		} else {
			this.allLoad = controller;
		}
		this.header.setScope(scope);
		this.header.setLoading(true);
		this.requestRender();

		const isActive = () => (scope === "current" ? this.currentLoad : this.allLoad) === controller;
		const onProgress = (loaded: number, total: number, partialSessions?: RecapSessionInfo[]) => {
			if (!isActive()) return;
			if (partialSessions) {
				const sessions = [...partialSessions];
				if (scope === "current") {
					this.currentSessions = sessions;
				} else {
					this.allSessions = sessions;
				}
				if (scope === this.scope) {
					this.sessionList.setSessions(sessions, showCwd, true);
				}
			}
			if (scope !== this.scope) return;
			this.header.setProgress(loaded, total);
			this.requestRender();
		};

		try {
			const sessions = await (scope === "current"
				? this.currentSessionsLoader(onProgress, controller.signal)
				: this.allSessionsLoader(onProgress, controller.signal));
			if (!isActive()) return;
			if (scope === "current") {
				this.currentSessions = sessions;
				this.currentLoad = null;
			} else {
				this.allSessions = sessions;
				this.allLoad = null;
			}
			if (scope !== this.scope) return;
			this.header.setLoading(false);
			this.sessionList.setSessions(sessions, showCwd);
			this.requestRender();
		} catch (err) {
			if (!isActive()) return;
			if (scope === "current") {
				this.currentLoad = null;
				this.currentSessions = null;
			} else {
				this.allLoad = null;
				this.allSessions = null;
			}
			if (scope !== this.scope) return;
			const message = err instanceof Error ? err.message : String(err);
			this.header.setLoading(false);
			this.header.setStatusMessage({ type: "error", message: `Failed to load sessions: ${message}` }, 4000);
			this.sessionList.setSessions([], showCwd);
			this.requestRender();
		}
	}

	private toggleSortMode(): void {
		this.sortMode = this.sortMode === "threaded" ? "recent" : this.sortMode === "recent" ? "relevance" : "threaded";
		this.header.setSortMode(this.sortMode);
		this.sessionList.setSortMode(this.sortMode);
		this.requestRender();
	}

	private toggleNameFilter(): void {
		this.nameFilter = this.nameFilter === "all" ? "named" : "all";
		this.header.setNameFilter(this.nameFilter);
		this.sessionList.setNameFilter(this.nameFilter);
		this.requestRender();
	}

	private async refreshSessionsAfterMutation(): Promise<void> {
		this.cancelLoads();
		this.currentSessions = null;
		this.allSessions = null;
		await this.loadScope(this.scope);
	}

	private toggleScope(): void {
		this.scope = this.scope === "current" ? "all" : "current";
		const sessions = this.scope === "current" ? this.currentSessions : this.allSessions;
		const loading = (this.scope === "current" ? this.currentLoad : this.allLoad) !== null;
		this.header.setScope(this.scope);
		this.header.setLoading(loading);
		this.sessionList.setSessions(sessions ?? [], this.scope === "all", loading || sessions === null);
		this.requestRender();
		if (sessions === null && !loading) {
			void this.loadScope(this.scope);
		}
	}
}

const MAX_DESCRIPTION_CONCURRENCY = 16;

async function enrichSessionsWithDescriptions(
	sessions: readonly SessionInfo[],
	descriptionCache: RecapDescriptionCache,
	currentSessionPathKey: string | undefined,
	liveDescription: string | undefined,
	signal?: AbortSignal,
): Promise<RecapSessionInfo[]> {
	const results = new Array<RecapSessionInfo>(sessions.length);
	let nextIndex = 0;

	const worker = async () => {
		while (nextIndex < sessions.length) {
			signal?.throwIfAborted();
			const idx = nextIndex++;
			const session = sessions[idx]!;
			let description: string | undefined;
			if (currentSessionPathKey && getSessionPathKey(session.path) === currentSessionPathKey && liveDescription) {
				description = liveDescription;
			} else {
				description = await descriptionCache.get(session.path, signal);
			}
			results[idx] = description ? { ...session, description } : { ...session };
		}
	};

	await Promise.all(
		Array.from({ length: Math.min(MAX_DESCRIPTION_CONCURRENCY, Math.max(1, sessions.length)) }, () => worker()),
	);
	return results;
}

/**
 * Open the recap-enhanced `/resume` session selector and switch to the chosen session.
 */
export async function openRecapResumeSelector(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	descriptionCache: RecapDescriptionCache,
): Promise<void> {
	if (!ctx.hasUI) return;

	const currentFile = ctx.sessionManager.getSessionFile();
	const currentPathKey = currentFile ? getSessionPathKey(currentFile) : undefined;
	const getLiveDescription = (): string | undefined => {
		try {
			const entries =
				typeof ctx.sessionManager.getBranch === "function"
					? ctx.sessionManager.getBranch()
					: ctx.sessionManager.getEntries();
			return getLatestRecap(entries)?.description || undefined;
		} catch {
			return undefined;
		}
	};

	const wrapLoader = (
		rawLoader: (
			onProgress?: (loaded: number, total: number, partial?: readonly SessionInfo[]) => void,
			signal?: AbortSignal,
		) => Promise<SessionInfo[]>,
	): ProgressLoader => {
		return async (onProgress, signal) => {
			const liveDesc = getLiveDescription();
			const rawSessions = await rawLoader((loaded, total, partial) => {
				if (!partial) {
					onProgress?.(loaded, total);
					return;
				}
				const mapped: RecapSessionInfo[] = partial.map((s) =>
					currentPathKey && getSessionPathKey(s.path) === currentPathKey && liveDesc
						? { ...s, description: liveDesc }
						: { ...s },
				);
				onProgress?.(loaded, total, mapped);
			}, signal);
			return enrichSessionsWithDescriptions(rawSessions, descriptionCache, currentPathKey, liveDesc, signal);
		};
	};

	const cwd = ctx.sessionManager.getCwd();
	const maybeCustomDirGetter = (ctx.sessionManager as { getCustomSessionDir?: () => string | undefined })
		.getCustomSessionDir;
	const customSessionDir =
		typeof maybeCustomDirGetter === "function" ? maybeCustomDirGetter.call(ctx.sessionManager) : undefined;
	const currentLoader = wrapLoader((onProgress, signal) =>
		SessionManager.list(cwd, customSessionDir, onProgress, signal),
	);
	const allLoader = wrapLoader((onProgress, signal) =>
		customSessionDir
			? SessionManager.listAll(customSessionDir, onProgress, signal)
			: SessionManager.listAll(onProgress, signal),
	);

	const selectedPath = await ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
		return new RecapSessionSelectorComponent(
			currentLoader,
			allLoader,
			(sessionPath) => done(sessionPath),
			() => done(undefined),
			() => tui.requestRender(),
			{
				theme,
				keybindings,
				currentSessionFilePath: currentFile,
				showRenameHint: true,
				getTerminalRows: () => tui.terminal?.rows,
				renameSession: async (sessionFilePath, nextName) => {
					const clean = nextName.trim();
					if (!clean) return;
					if (currentPathKey && getSessionPathKey(sessionFilePath) === currentPathKey) {
						pi.setSessionName(clean);
					} else {
						const mgr = SessionManager.open(sessionFilePath);
						mgr.appendSessionInfo(clean);
					}
				},
			},
		);
	});

	if (selectedPath) {
		let alive = false;
		try {
			void ctx.hasUI;
			alive = true;
		} catch {
			alive = false;
		}
		if (alive) {
			await ctx.switchSession(selectedPath);
		}
	}
}
