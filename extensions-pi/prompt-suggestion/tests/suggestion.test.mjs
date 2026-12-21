import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildSuggestionRequest,
	buildSuggestionSystemPrompt,
	cleanSuggestionText,
	collapseSkillBlocks,
	didLastAssistantFail,
	estimateTextTokens,
	extractPureConversation,
	sliceTextTailToTokens,
	SUGGESTION_DEMAND,
} from "../suggestion.ts";

test("system instruction uses direct imperative demand without 'You are' persona framing", () => {
	assert.doesNotMatch(SUGGESTION_DEMAND, /\byou are\b/i);

	const activeSystemPrompt = "As an agent, follow project rules.\nEvery conversation starts with ro.";
	const built = buildSuggestionSystemPrompt(activeSystemPrompt);

	assert.ok(built.startsWith(SUGGESTION_DEMAND));
	const tagStart = built.indexOf("<system_prompt>");
	assert.ok(tagStart > SUGGESTION_DEMAND.length, "active system prompt follows the direct demand");
	assert.ok(built.includes(`<system_prompt>\n${activeSystemPrompt}\n</system_prompt>`));
});

test("extractPureConversation keeps only pure user/assistant text and honors context_edit + skill collapse", () => {
	const skillExpanded = [
		'<skill name="grill-me" location="/home/master/.agents/skills/grill-me/SKILL.md">',
		"References are relative to /home/master/.agents/skills/grill-me.",
		"",
		"# Grill Me",
		"Very long skill body that should not bloat the conversation...",
		"</skill>",
		"",
		"stress-test our caching plan",
	].join("\n");

	const branch = [
		{
			id: "sys1",
			type: "message",
			message: { role: "system", content: "system state" },
		},
		{
			id: "u1",
			type: "message",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Inspect auth.ts and propose a fix" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
			},
		},
		{
			id: "a1-failed-retry",
			type: "message",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "OMITTED_RETRY_TEXT" }],
			},
		},
		{
			id: "edit1",
			type: "context_edit",
			targetId: "a1-failed-retry",
			replacement: null,
		},
		{
			id: "a2-tool-turn",
			type: "message",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinking: "SECRET_THINKING_PROGRESS" },
					{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "auth.ts" } },
				],
			},
		},
		{
			id: "tr1",
			type: "message",
			message: {
				role: "toolResult",
				content: [{ type: "text", text: "SECRET_TOOL_RESULT_PAYLOAD" }],
			},
		},
		{
			id: "bash1",
			type: "message",
			message: { role: "bashExecution", command: "ls", output: "SECRET_USER_BASH" },
		},
		{
			id: "cm1",
			type: "custom_message",
			content: "EXTENSION_CUSTOM_MESSAGE",
		},
		{
			id: "comp1",
			type: "compaction",
			summary: "COMPACTION_SUMMARY_TEXT",
		},
		{
			id: "a3-answer",
			type: "message",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{ type: "thinking", thinking: "MORE_THINKING_TO_EXCLUDE" },
					{ type: "text", text: "Plan: validate token expiry before refresh." },
				],
			},
		},
		{
			id: "u2-skill",
			type: "message",
			message: { role: "user", content: skillExpanded },
		},
		{
			id: "a4-aborted",
			type: "message",
			message: {
				role: "assistant",
				stopReason: "aborted",
				content: [{ type: "text", text: "ABORTED_PARTIAL_REPLY" }],
			},
		},
		{
			id: "u3-edited",
			type: "message",
			message: { role: "user", content: "OLD_DRAFT_TEXT" },
		},
		{
			id: "edit2",
			type: "context_edit",
			targetId: "u3-edited",
			replacement: { content: "Updated user question" },
		},
		{
			id: "a5-final",
			type: "message",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "Here are three edge cases to consider." }],
			},
		},
	];

	const turns = extractPureConversation(branch);
	assert.deepEqual(turns, [
		{ role: "user", text: "Inspect auth.ts and propose a fix" },
		{ role: "assistant", text: "Plan: validate token expiry before refresh." },
		{ role: "user", text: "/skill:grill-me stress-test our caching plan" },
		{ role: "user", text: "Updated user question" },
		{ role: "assistant", text: "Here are three edge cases to consider." },
	]);
	assert.equal(didLastAssistantFail(branch), false);
});

test("didLastAssistantFail detects terminal error or abort unless omitted by context_edit", () => {
	const errored = [
		{ id: "u1", type: "message", message: { role: "user", content: "hi" } },
		{ id: "a1", type: "message", message: { role: "assistant", stopReason: "error", content: [] } },
	];
	assert.equal(didLastAssistantFail(errored), true);

	const recovered = [
		...errored,
		{ id: "e1", type: "context_edit", targetId: "a1", replacement: null },
		{
			id: "a2",
			type: "message",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hello" }] },
		},
	];
	assert.equal(didLastAssistantFail(recovered), false);
});

test("collapseSkillBlocks handles bare skill invocation without trailing args", () => {
	const raw = '<skill name="pi-docs" location="/path/SKILL.md">\nBody\n</skill>';
	assert.equal(collapseSkillBlocks(raw), "/skill:pi-docs");
	assert.equal(collapseSkillBlocks("plain prompt"), "plain prompt");
});

test("buildSuggestionRequest preserves full conversation when within utility-model contextWindow", () => {
	const turns = [
		{ role: "user", text: "First instruction" },
		{ role: "assistant", text: "First response" },
		{ role: "user", text: "Second instruction" },
		{ role: "assistant", text: "Second response" },
	];
	const req = buildSuggestionRequest({
		turns,
		currentSystemPrompt: "Short system prompt",
		contextWindow: 32_768,
		modelMaxTokens: 4096,
		thinkingLevel: "off",
	});
	assert.ok(req);
	assert.equal(req.truncated, false);
	assert.equal(req.maxTokens, 128);
	for (const turn of turns) {
		assert.ok(req.prompt.includes(turn.text), `expected ${turn.text} in prompt`);
	}
});

test("buildSuggestionRequest retains from the end and truncates earlier turns on small contextWindow", () => {
	const turns = [
		{ role: "user", text: `OLDEST_TURN_${"alpha ".repeat(120)}` },
		{ role: "assistant", text: `MIDDLE_TURN_${"beta ".repeat(120)}` },
		{ role: "user", text: "RECENT_USER_QUESTION: ready to apply?" },
		{ role: "assistant", text: "RECENT_ASSISTANT_REPLY: Plan ready in ro mode." },
	];

	const req = buildSuggestionRequest({
		turns,
		currentSystemPrompt: "Every conversation starts with ro. Say rw to execute.",
		contextWindow: 360,
		modelMaxTokens: 128,
		thinkingLevel: "off",
	});

	assert.ok(req);
	assert.equal(req.truncated, true);
	assert.ok(!req.prompt.includes("OLDEST_TURN_"), "oldest turn should be truncated away");
	assert.ok(req.prompt.includes("RECENT_USER_QUESTION: ready to apply?"));
	assert.ok(req.prompt.includes("RECENT_ASSISTANT_REPLY: Plan ready in ro mode."));

	const totalEstimated = estimateTextTokens(req.systemPrompt) + estimateTextTokens(req.prompt) + req.maxTokens;
	assert.ok(totalEstimated <= 360, `expected total tokens ${totalEstimated} <= 360`);
});

test("tail truncation handles oversized single CJK/emoji turn without splitting UTF-8 code points", () => {
	const cjkBody = `${"前文内容🚀".repeat(200)}末尾保留关键字_TAIL_ANCHOR`;
	const sliced = sliceTextTailToTokens(cjkBody, 30);
	assert.ok(!sliced.includes("\uFFFD"), "must never produce replacement chars");
	assert.ok(sliced.endsWith("末尾保留关键字_TAIL_ANCHOR"));
	assert.ok(estimateTextTokens(sliced) <= 30);

	const req = buildSuggestionRequest({
		turns: [{ role: "assistant", text: cjkBody }],
		currentSystemPrompt: "很长的系统提示词。".repeat(150),
		contextWindow: 260,
		modelMaxTokens: 64,
		thinkingLevel: "off",
	});
	assert.ok(req);
	assert.equal(req.truncated, true);
	assert.ok(!req.prompt.includes("\uFFFD"));
	assert.ok(!req.systemPrompt.includes("\uFFFD"));
	assert.ok(req.prompt.includes("TAIL_ANCHOR"), "most recent tail must be retained");
});

test("cleanSuggestionText strips outer fences and matching quotes while preserving inner syntax", () => {
	assert.equal(cleanSuggestionText("  rw  \n"), "rw");
	assert.equal(cleanSuggestionText('"run the unit tests"'), "run the unit tests");
	assert.equal(cleanSuggestionText("'git status'"), "git status");
	assert.equal(cleanSuggestionText('rg "foo" src/'), 'rg "foo" src/');
	assert.equal(cleanSuggestionText('`"quoted"`'), '`"quoted"`');
	assert.equal(cleanSuggestionText("```text\njust test\n```"), "just test");
	assert.equal(cleanSuggestionText("line 1\nline 2"), "line 1\nline 2");
	assert.equal(cleanSuggestionText("   \n\t  "), undefined);
});
