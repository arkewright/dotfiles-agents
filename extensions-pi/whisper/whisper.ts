import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import type { AutocompleteSuggestions } from "@earendil-works/pi-tui";

export const WHISPER_CUSTOM_TYPE = "whisper";
export const WHISPER_STATUS_KEY = "whisper";

export interface WhisperRecord {
	enabled: true;
	activatedAt: string;
}

export interface SessionEntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

export interface SessionHeaderLike {
	parentSession?: string;
}

export interface SlashCommandInfoLike {
	name: string;
	source: "extension" | "prompt" | "skill";
}

/**
 * Entry types that represent prior conversation, injected LLM context, summaries,
 * or billed model calls. Presence of any of these anywhere in the session tree
 * disqualifies the session from entering whisper mode.
 */
const HISTORY_ENTRY_TYPES = new Set([
	"message",
	"custom_message",
	"compaction",
	"branch_summary",
	"context_edit",
	"usage",
]);

/**
 * Whether `entries` (across the entire session tree) already activates whisper mode.
 * Checking all entries rather than only the current branch keeps whisper mode permanent
 * even if the user navigates `/tree` back to an entry before the `whisper` marker.
 */
export function hasWhisperEntry(entries: readonly SessionEntryLike[]): boolean {
	return entries.some(
		(entry) =>
			entry.type === "custom" &&
			entry.customType === WHISPER_CUSTOM_TYPE &&
			(entry.data as { enabled?: unknown } | undefined)?.enabled !== false,
	);
}

/**
 * Whether a session already has any history or was forked/derived from a parent session.
 * Setup-only entries (`model_change`, `thinking_level_change`, `session_info`, `label`,
 * and non-context `custom` entries) are allowed in a pure new session.
 */
export function hasSessionHistory(
	entries: readonly SessionEntryLike[],
	header?: SessionHeaderLike | null,
): boolean {
	if (typeof header?.parentSession === "string" && header.parentSession.trim().length > 0) {
		return true;
	}
	return entries.some((entry) => HISTORY_ENTRY_TYPES.has(entry.type));
}

/**
 * Strip every prompt source, context file (`AGENTS.md`), skill, tool snippet/guideline,
 * and custom section in place, forcing the rendered system prompt to `""`.
 */
export function clearSystemPromptOptions(options: BuildSystemPromptOptions): void {
	options.customPrompt = "";
	options.forceSystemPrompt = "";
	options.appendSystemPrompt = "";

	if (options.selectedTools) options.selectedTools.length = 0;
	else options.selectedTools = [];

	if (options.hiddenTools) options.hiddenTools.length = 0;
	else options.hiddenTools = [];

	if (options.toolSnippets) {
		for (const key of Object.keys(options.toolSnippets)) {
			delete options.toolSnippets[key];
		}
	} else {
		options.toolSnippets = {};
	}

	if (options.toolGuidelines) {
		for (const key of Object.keys(options.toolGuidelines)) {
			delete options.toolGuidelines[key];
		}
	} else {
		options.toolGuidelines = {};
	}

	if (options.promptGuidelines) options.promptGuidelines.length = 0;
	else options.promptGuidelines = [];

	if (options.sections) {
		for (const key of Object.keys(options.sections)) {
			delete options.sections[key];
		}
	} else {
		options.sections = {};
	}

	if (options.contextFiles) options.contextFiles.length = 0;
	else options.contextFiles = [];

	if (options.skills) options.skills.length = 0;
	else options.skills = [];
}

/**
 * Detect slash inputs that Pi would otherwise expand into skill files (`/skill:<name>`)
 * or file-based prompt templates (`/<template>`).
 */
export function matchBlockedSlashExpansion(
	text: string,
	commands: readonly SlashCommandInfoLike[],
): "skill" | "prompt" | undefined {
	if (!text.startsWith("/")) return undefined;
	if (text.startsWith("/skill:")) return "skill";

	const match = /^\/([^\s]+)/.exec(text);
	const commandName = match?.[1];
	if (!commandName) return undefined;

	for (const cmd of commands) {
		if (cmd.name !== commandName) continue;
		if (cmd.source === "skill") return "skill";
		if (cmd.source === "prompt") return "prompt";
	}
	return undefined;
}

/**
 * Filter skill and prompt-template entries out of `/` command autocomplete suggestions
 * while leaving extension/built-in commands and `@`/path completions untouched.
 */
export function filterWhisperAutocomplete(
	suggestions: AutocompleteSuggestions | null,
	commands: readonly SlashCommandInfoLike[],
): AutocompleteSuggestions | null {
	if (!suggestions || !suggestions.prefix.startsWith("/") || suggestions.prefix.includes(" ")) {
		return suggestions;
	}

	const blockedNames = new Set(
		commands
			.filter((cmd) => cmd.source === "skill" || cmd.source === "prompt")
			.map((cmd) => cmd.name),
	);

	const items = suggestions.items.filter((item) => {
		const bare = item.value.startsWith("/") ? item.value.slice(1) : item.value;
		return !bare.startsWith("skill:") && !blockedNames.has(bare);
	});

	return items.length > 0 ? { ...suggestions, items } : null;
}

/** Minimal empty system message carrying zero prompt text, sections, or tool declarations. */
export function toEmptySystemMessage(timestamp = Date.now()): {
	role: "system";
	content: "";
	timestamp: number;
} {
	return {
		role: "system",
		content: "",
		timestamp,
	};
}

export interface SanitizedWhisperTranscript {
	messages: AgentMessage[];
	conversationCount: number;
	endsWithAssistant: boolean;
}

/**
 * Reduce the full transcript to an empty leading system placeholder (preserving Pi's
 * index-0 system-message invariant while declaring no prompt text and no tools) plus
 * pure user/assistant communication (and compaction/branch summaries if ever compacted).
 *
 * Drops mid-conversation system patches, tool calls, tool results, `!` bash executions,
 * and extension-injected `custom` messages.
 */
export function sanitizeWhisperTranscript(messages: readonly AgentMessage[]): SanitizedWhisperTranscript {
	const first = messages[0];
	const hadLeadingSystemMessage = first?.role === "system";
	const conversation: AgentMessage[] = [];

	for (const message of messages) {
		switch (message.role) {
			case "user":
			case "compactionSummary":
			case "branchSummary":
				conversation.push(message);
				break;
			case "assistant": {
				const filteredContent = message.content.filter((block) => block.type !== "toolCall");
				if (filteredContent.length === 0) break;
				conversation.push(
					filteredContent.length === message.content.length
						? message
						: { ...message, content: filteredContent },
				);
				break;
			}
			default:
				break;
		}
	}

	const last = conversation[conversation.length - 1];
	const endsWithAssistant = last?.role === "assistant";
	const sanitizedMessages: AgentMessage[] = hadLeadingSystemMessage
		? [toEmptySystemMessage(first.timestamp), ...conversation]
		: conversation;

	return {
		messages: sanitizedMessages,
		conversationCount: conversation.length,
		endsWithAssistant,
	};
}
