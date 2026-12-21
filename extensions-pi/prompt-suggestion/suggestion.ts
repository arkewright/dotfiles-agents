/**
 * Pure conversation extraction, direct-instruction system prompt builder,
 * UTF-8 byte-safe tail truncation, and suggestion text cleanup.
 */

export const UTILITY_MODEL_CHANNEL = "pi.utility-model:get";

export const DEFAULT_CONTEXT_WINDOW = 32_768;

/**
 * Direct imperative instruction without persona framing ("You are ..."),
 * followed by the session's active system prompt inside <system_prompt>.
 */
export const SUGGESTION_DEMAND = [
	"Suggest the user's next prompt to the agent based on the conversation transcript and the active session system prompt below.",
	"Match the user's language, brevity, and workflow rules; do not reply as the agent.",
	"Output only the raw prompt text with no quotes, markdown fences, labels, or explanation.",
].join("\n");

export interface ConversationTurn {
	role: "user" | "assistant";
	text: string;
}

export interface BranchMessageLike {
	role?: string;
	content?: unknown;
	stopReason?: string;
}

export interface BranchEntryLike {
	id?: string;
	type?: string;
	message?: BranchMessageLike;
	targetId?: string;
	replacement?: { content: unknown } | null;
}

export interface BuildSuggestionRequestOptions {
	turns: readonly ConversationTurn[];
	currentSystemPrompt: string;
	contextWindow?: number;
	modelMaxTokens?: number;
	thinkingLevel?: string;
}

export interface SuggestionRequest {
	systemPrompt: string;
	prompt: string;
	maxTokens: number;
	truncated: boolean;
}

const EXPANDED_SKILL_RE =
	/^<skill\s+name="([^"\r\n]+)"\s+location="[^"\r\n]*">\r?\n[\s\S]*?\r?\n<\/skill>(?:\r?\n\r?\n([\s\S]*))?$/;

/**
 * Collapse Pi's expanded `<skill name="X" location="...">...</skill>` block back to `/skill:X`
 * so full SKILL.md bodies do not flood the pure conversation transcript.
 */
export function collapseSkillBlocks(text: string): string {
	const match = EXPANDED_SKILL_RE.exec(text);
	if (!match) return text;
	const name = match[1]!;
	const args = match[2]?.trim();
	return args ? `/skill:${name} ${args}` : `/skill:${name}`;
}

/** Extract only `type: "text"` blocks (or plain string content), ignoring thinking, toolCall, and image blocks. */
export function extractTextBlocks(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";

	let combined = "";
	for (const item of content) {
		if (typeof item !== "object" || item === null) continue;
		const block = item as { type?: unknown; text?: unknown };
		if (block.type !== "text" || typeof block.text !== "string" || block.text.length === 0) continue;
		if (combined.length === 0) {
			combined = block.text;
		} else if (combined.endsWith("\n") || block.text.startsWith("\n")) {
			combined += block.text;
		} else {
			combined += `\n${block.text}`;
		}
	}
	return combined;
}

function collectContextEdits(branchEntries: readonly BranchEntryLike[]): Map<string, { content: unknown } | null> {
	const edits = new Map<string, { content: unknown } | null>();
	for (const entry of branchEntries) {
		if (entry.type === "context_edit" && typeof entry.targetId === "string") {
			edits.set(entry.targetId, entry.replacement ?? null);
		}
	}
	return edits;
}

/**
 * True when the latest non-omitted user/assistant message on the branch is an assistant response
 * that ended in `"error"` or `"aborted"`, meaning the agent run did not complete a valid reply.
 */
export function didLastAssistantFail(branchEntries: readonly BranchEntryLike[]): boolean {
	const edits = collectContextEdits(branchEntries);
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i]!;
		if (entry.type !== "message" || !entry.message) continue;
		if (typeof entry.id === "string" && edits.get(entry.id) === null) continue;
		const role = entry.message.role;
		if (role === "assistant") {
			const stop = entry.message.stopReason;
			return stop === "error" || stop === "aborted";
		}
		if (role === "user") {
			return false;
		}
	}
	return false;
}

/**
 * Extract pure user/assistant text conversation from an active branch, applying `context_edit`
 * entries and excluding tool calls, tool results, thinking blocks, images, custom messages,
 * bash executions, and compaction/branch summaries.
 */
export function extractPureConversation(branchEntries: readonly BranchEntryLike[]): ConversationTurn[] {
	const edits = collectContextEdits(branchEntries);
	const turns: ConversationTurn[] = [];

	for (const entry of branchEntries) {
		if (entry.type !== "message" || !entry.message) continue;

		let content = entry.message.content;
		if (typeof entry.id === "string" && edits.has(entry.id)) {
			const edit = edits.get(entry.id);
			if (edit === null) continue;
			content = edit?.content;
		}

		const role = entry.message.role;
		if (role === "user") {
			const text = collapseSkillBlocks(extractTextBlocks(content)).trim();
			if (text.length > 0) {
				turns.push({ role: "user", text });
			}
		} else if (role === "assistant") {
			const stop = entry.message.stopReason;
			if (stop === "error" || stop === "aborted" || stop === "pending") continue;
			const text = extractTextBlocks(content).trim();
			if (text.length > 0) {
				turns.push({ role: "assistant", text });
			}
		}
	}

	return turns;
}

export function buildSuggestionSystemPrompt(currentSystemPrompt: string): string {
	return `${SUGGESTION_DEMAND}\n\n<system_prompt>\n${currentSystemPrompt}\n</system_prompt>`;
}

/**
 * Conservative token estimate (~3 UTF-8 bytes per token) so ASCII, code, emoji,
 * and 3-byte UTF-8 CJK text stay within the utility model's context window.
 */
export function estimateTextTokens(text: string): number {
	if (!text) return 0;
	return Math.ceil(Buffer.byteLength(text, "utf8") / 3);
}

/**
 * Retain the tail of `text` within `maxTokens` (~3 UTF-8 bytes/token) without splitting
 * multi-byte UTF-8 characters.
 */
export function sliceTextTailToTokens(text: string, maxTokens: number): string {
	if (!text || maxTokens <= 0) return "";
	const maxBytes = Math.floor(maxTokens * 3);
	if (maxBytes <= 0) return "";

	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;

	const ellipsis = "…";
	const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8"); // 3 bytes
	const useEllipsis = maxBytes >= ellipsisBytes * 2;
	const tailBudget = useEllipsis ? maxBytes - ellipsisBytes : maxBytes;

	let start = buf.length - tailBudget;
	while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
		start++;
	}
	const tail = buf.subarray(start).toString("utf8");
	if (!tail) return "";
	return useEllipsis ? `${ellipsis}${tail}` : tail;
}

function formatConversationTurn(turn: ConversationTurn): string {
	return `<message role="${turn.role}">\n${turn.text}\n</message>`;
}

/**
 * Build the utility-model request, retaining conversation messages from the end and
 * truncating earlier content when the conversation exceeds the utility model's context window.
 */
export function buildSuggestionRequest(options: BuildSuggestionRequestOptions): SuggestionRequest | undefined {
	const { turns, currentSystemPrompt } = options;
	if (turns.length === 0) return undefined;

	const effectiveWindow =
		typeof options.contextWindow === "number" && Number.isFinite(options.contextWindow) && options.contextWindow > 0
			? Math.floor(options.contextWindow)
			: DEFAULT_CONTEXT_WINDOW;

	const desiredOutputTokens = options.thinkingLevel && options.thinkingLevel !== "off" ? 1024 : 128;
	const modelCappedOutput =
		typeof options.modelMaxTokens === "number" && Number.isFinite(options.modelMaxTokens) && options.modelMaxTokens > 0
			? Math.min(desiredOutputTokens, Math.floor(options.modelMaxTokens))
			: desiredOutputTokens;
	const maxTokens = Math.max(16, Math.min(modelCappedOutput, Math.max(16, Math.floor(effectiveWindow * 0.2))));
	const safetyMargin = Math.min(
		Math.max(128, Math.ceil(effectiveWindow * 0.05)),
		Math.max(8, Math.floor(effectiveWindow * 0.15)),
	);
	const inputBudget = Math.max(24, effectiveWindow - maxTokens - safetyMargin);

	const fullSystemPrompt = buildSuggestionSystemPrompt(currentSystemPrompt);
	const fullBlocks = turns.map(formatConversationTurn);
	const fullPrompt = `<conversation>\n${fullBlocks.join("\n")}\n</conversation>`;

	const fullSystemTokens = estimateTextTokens(fullSystemPrompt);
	const fullPromptTokens = estimateTextTokens(fullPrompt);
	if (fullSystemTokens + fullPromptTokens <= inputBudget) {
		return {
			systemPrompt: fullSystemPrompt,
			prompt: fullPrompt,
			maxTokens,
			truncated: false,
		};
	}

	// Only trim <system_prompt> when an unusually small utility-model window would otherwise
	// leave less than 40% (up to 2048 tokens) of input budget for the recent conversation.
	let systemPrompt = fullSystemPrompt;
	let systemTokens = fullSystemTokens;
	const minConversationBudget = Math.min(2048, Math.max(32, Math.floor(inputBudget * 0.4)));
	if (systemTokens > inputBudget - minConversationBudget) {
		const systemWrapperTokens = estimateTextTokens(buildSuggestionSystemPrompt(""));
		const allowedCurrentSystemTokens = Math.max(0, inputBudget - minConversationBudget - systemWrapperTokens);
		const trimmedCurrentSystem = sliceTextTailToTokens(currentSystemPrompt, allowedCurrentSystemTokens);
		systemPrompt = buildSuggestionSystemPrompt(trimmedCurrentSystem);
		systemTokens = estimateTextTokens(systemPrompt);
	}

	const convWrapperTokens = estimateTextTokens("<conversation>\n\n</conversation>");
	const convBudget = Math.max(12, inputBudget - systemTokens - convWrapperTokens);

	const keptReversed: string[] = [];
	let usedTokens = 0;
	let truncated = false;

	for (let i = turns.length - 1; i >= 0; i--) {
		const turn = turns[i]!;
		const block = formatConversationTurn(turn);
		const sepTokens = keptReversed.length > 0 ? 1 : 0;
		const blockTokens = estimateTextTokens(block) + sepTokens;

		if (usedTokens + blockTokens <= convBudget) {
			keptReversed.push(block);
			usedTokens += blockTokens;
			continue;
		}

		truncated = true;
		const tagShellTokens = estimateTextTokens(`<message role="${turn.role}">\n\n</message>`) + sepTokens;
		const remainingTextTokens = convBudget - usedTokens - tagShellTokens;
		if (keptReversed.length === 0 || remainingTextTokens >= 24) {
			const tailText = sliceTextTailToTokens(turn.text, Math.max(1, remainingTextTokens)).trim();
			if (tailText.length > 0) {
				keptReversed.push(`<message role="${turn.role}">\n${tailText}\n</message>`);
			}
		}
		break;
	}

	if (keptReversed.length === 0) return undefined;
	keptReversed.reverse();

	return {
		systemPrompt,
		prompt: `<conversation>\n${keptReversed.join("\n")}\n</conversation>`,
		maxTokens,
		truncated,
	};
}

/**
 * Normalize raw utility-model completion text into a clean prompt suggestion,
 * stripping accidental outer markdown fences or matching single-line quotes.
 */
export function cleanSuggestionText(raw: string): string | undefined {
	let text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
	if (!text) return undefined;

	const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/.exec(text);
	if (fenced) {
		text = fenced[1]!.trim();
	}

	if (!text.includes("\n") && text.length >= 2) {
		const first = text[0];
		const last = text[text.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
			const inner = text.slice(1, -1);
			if (!inner.includes(first)) {
				text = inner.trim();
			}
		}
	}

	return text.length > 0 ? text : undefined;
}
