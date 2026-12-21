import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clearSystemPromptOptions,
	filterWhisperAutocomplete,
	hasSessionHistory,
	hasWhisperEntry,
	matchBlockedSlashExpansion,
	sanitizeWhisperTranscript,
	toEmptySystemMessage,
	WHISPER_CUSTOM_TYPE,
} from "../whisper.ts";

test("hasSessionHistory allows pure new session setup entries and rejects any history or parentSession", () => {
	assert.equal(hasSessionHistory([]), false);
	assert.equal(
		hasSessionHistory([
			{ type: "model_change" },
			{ type: "thinking_level_change" },
			{ type: "session_info" },
			{ type: "label" },
			{ type: "custom", customType: "sandbox-permissions" },
		]),
		false,
	);

	assert.equal(hasSessionHistory([], { parentSession: "/tmp/parent.jsonl" }), true);

	for (const historyType of [
		"message",
		"custom_message",
		"compaction",
		"branch_summary",
		"context_edit",
		"usage",
	]) {
		assert.equal(
			hasSessionHistory([{ type: "model_change" }, { type: historyType }]),
			true,
			`expected ${historyType} to count as history`,
		);
	}
});

test("hasWhisperEntry detects persisted whisper marker unless explicitly disabled", () => {
	assert.equal(hasWhisperEntry([{ type: "model_change" }]), false);
	assert.equal(
		hasWhisperEntry([{ type: "custom", customType: WHISPER_CUSTOM_TYPE, data: { enabled: true } }]),
		true,
	);
	assert.equal(
		hasWhisperEntry([{ type: "custom", customType: WHISPER_CUSTOM_TYPE }]),
		true,
	);
	assert.equal(
		hasWhisperEntry([{ type: "custom", customType: WHISPER_CUSTOM_TYPE, data: { enabled: false } }]),
		false,
	);
});

test("clearSystemPromptOptions empties every prompt, tool, file, skill, and section input in place", () => {
	const options = {
		cwd: "/tmp/demo",
		customPrompt: "custom system",
		forceSystemPrompt: "forced",
		appendSystemPrompt: "appended",
		selectedTools: ["read", "bash"],
		hiddenTools: ["bash"],
		toolSnippets: { read: "Read file" },
		toolGuidelines: { read: ["Use read"] },
		promptGuidelines: ["Rule 1"],
		sections: { mcp_servers: "mcp", codemode: "cm" },
		contextFiles: [{ path: "/tmp/AGENTS.md", content: "rules" }],
		skills: [{ name: "web-search", description: "desc", filePath: "/tmp/SKILL.md", baseDir: "/tmp", sourceInfo: { path: "/tmp", source: "local", scope: "user", origin: "top-level" } }],
	};

	clearSystemPromptOptions(options);

	assert.equal(options.customPrompt, "");
	assert.equal(options.forceSystemPrompt, "");
	assert.equal(options.appendSystemPrompt, "");
	assert.deepEqual(options.selectedTools, []);
	assert.deepEqual(options.hiddenTools, []);
	assert.deepEqual(options.toolSnippets, {});
	assert.deepEqual(options.toolGuidelines, {});
	assert.deepEqual(options.promptGuidelines, []);
	assert.deepEqual(options.sections, {});
	assert.deepEqual(options.contextFiles, []);
	assert.deepEqual(options.skills, []);
});

test("matchBlockedSlashExpansion and filterWhisperAutocomplete block skills and prompt templates only", () => {
	const commands = [
		{ name: "whisper", source: "extension" },
		{ name: "context", source: "extension" },
		{ name: "review-pr", source: "prompt" },
		{ name: "skill:web-search", source: "skill" },
	];

	assert.equal(matchBlockedSlashExpansion("/skill:web-search query", commands), "skill");
	assert.equal(matchBlockedSlashExpansion("/skill:unknown", commands), "skill");
	assert.equal(matchBlockedSlashExpansion("/review-pr 123", commands), "prompt");
	assert.equal(matchBlockedSlashExpansion("/whisper", commands), undefined);
	assert.equal(matchBlockedSlashExpansion("/context all", commands), undefined);
	assert.equal(matchBlockedSlashExpansion("hello /skill:web-search", commands), undefined);

	const filtered = filterWhisperAutocomplete(
		{
			prefix: "/",
			items: [
				{ value: "whisper", label: "whisper" },
				{ value: "model", label: "model" },
				{ value: "skill:web-search", label: "skill:web-search" },
				{ value: "review-pr", label: "review-pr" },
			],
		},
		commands,
	);
	assert.deepEqual(filtered, {
		prefix: "/",
		items: [
			{ value: "whisper", label: "whisper" },
			{ value: "model", label: "model" },
		],
	});

	// Non-slash path/argument completions stay untouched.
	const fileSuggestions = {
		prefix: "@src/",
		items: [{ value: "@src/review-pr", label: "src/review-pr" }],
	};
	assert.equal(filterWhisperAutocomplete(fileSuggestions, commands), fileSuggestions);
});

test("sanitizeWhisperTranscript strips system sections/tools, toolCalls, toolResults, custom, and bashExecution", () => {
	const transcript = [
		{
			role: "system",
			content: "You are a coding agent",
			sections: { preamble: "hello", project_context: "AGENTS" },
			toolsAdded: [{ name: "bash", description: "run", parameters: {} }],
			timestamp: 100,
		},
		{
			role: "user",
			content: [{ type: "text", text: "Hi!" }],
			timestamp: 101,
		},
		{
			role: "custom",
			customType: "agent-mail",
			content: "secret mail",
			display: true,
			timestamp: 102,
		},
		{
			role: "bashExecution",
			command: "ls",
			output: "file.txt",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 103,
		},
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "hmm" },
				{ type: "text", text: "Hello back!" },
				{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "pwd" } },
			],
			api: "openai-completions",
			provider: "test",
			model: "test-model",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 104,
		},
		{
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "bash",
			content: [{ type: "text", text: "/tmp" }],
			isError: false,
			timestamp: 105,
		},
		{
			role: "system",
			content: "",
			sections: { mcp_servers: "new mcp" },
			timestamp: 106,
		},
		{
			role: "user",
			content: [{ type: "text", text: "Second question" }],
			timestamp: 107,
		},
	];

	const sanitized = sanitizeWhisperTranscript(transcript);
	assert.equal(sanitized.conversationCount, 3);
	assert.equal(sanitized.endsWithAssistant, false);
	assert.deepEqual(sanitized.messages[0], toEmptySystemMessage(100));
	assert.equal(sanitized.messages.length, 4);
	assert.equal(sanitized.messages[1].role, "user");
	assert.equal(sanitized.messages[2].role, "assistant");
	assert.deepEqual(sanitized.messages[2].content, [
		{ type: "thinking", thinking: "hmm" },
		{ type: "text", text: "Hello back!" },
	]);
	assert.equal(sanitized.messages[3].role, "user");
});
