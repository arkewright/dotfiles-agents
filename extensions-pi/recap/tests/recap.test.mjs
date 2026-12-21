import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	buildRecapRequest,
	estimateTokens,
	extractPureConversation,
	findLatestUserTurn,
	getLatestRecap,
	hasRecapEntry,
	parseRecapResponse,
	RECAP_CUSTOM_TYPE,
	RECAP_IMPERATIVE_PROMPT,
	RecapDescriptionCache,
	readRecapDescriptionFromFile,
	retainConversationFromEnd,
	sliceTextFromEndToTokenBudget,
} from "../recap.ts";

describe("extractPureConversation", () => {
	test("keeps only user and assistant text, excluding thinking, tool calls, tool results, images, and non-chat entries", () => {
		const entries = [
			{
				type: "message",
				id: "sys1",
				parentId: null,
				timestamp: "2026-12-20T00:00:00Z",
				message: { role: "system", content: "System rules" },
			},
			{
				type: "message",
				id: "u1",
				parentId: "sys1",
				timestamp: "2026-12-20T00:00:01Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "  Build the recap extension  " },
						{ type: "image", data: "AAAA", mimeType: "image/png" },
					],
				},
			},
			{
				type: "message",
				id: "a1-tools-only",
				parentId: "u1",
				timestamp: "2026-12-20T00:00:02Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Let me inspect files first..." },
						{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } },
					],
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1-tools-only",
				timestamp: "2026-12-20T00:00:03Z",
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "bash",
					content: [{ type: "text", text: "huge tool output that must be excluded" }],
				},
			},
			{
				type: "compaction",
				id: "c1",
				parentId: "tr1",
				timestamp: "2026-12-20T00:00:04Z",
				summary: "Compaction summary",
				firstKeptEntryId: "u1",
				tokensBefore: 1000,
			},
			{
				type: "custom_message",
				id: "cm1",
				parentId: "c1",
				timestamp: "2026-12-20T00:00:05Z",
				customType: "job",
				content: "job notification",
				display: true,
			},
			{
				type: "message",
				id: "a2",
				parentId: "cm1",
				timestamp: "2026-12-20T00:00:06Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Ready to summarize plan" },
						{ type: "text", text: "Plan ready." },
						{ type: "text", text: "Reply rw to proceed." },
					],
				},
			},
		];

		const turns = extractPureConversation(entries);
		assert.deepEqual(turns, [
			{ id: "u1", role: "user", text: "Build the recap extension" },
			{ id: "a2", role: "assistant", text: "Plan ready.\nReply rw to proceed." },
		]);
		assert.deepEqual(findLatestUserTurn(entries), {
			id: "u1",
			role: "user",
			text: "Build the recap extension",
		});
	});

	test("honors context_edit replacements and null deletions", () => {
		const entries = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-12-20T00:00:01Z",
				message: { role: "user", content: "Old draft" },
			},
			{
				type: "message",
				id: "u2",
				parentId: "u1",
				timestamp: "2026-12-20T00:00:02Z",
				message: { role: "user", content: "Redacted secret" },
			},
			{
				type: "context_edit",
				id: "ce1",
				parentId: "u2",
				timestamp: "2026-12-20T00:00:03Z",
				targetId: "u1",
				replacement: { content: "Edited instruction" },
			},
			{
				type: "context_edit",
				id: "ce2",
				parentId: "ce1",
				timestamp: "2026-12-20T00:00:04Z",
				targetId: "u2",
				replacement: null,
			},
		];

		assert.deepEqual(extractPureConversation(entries), [
			{ id: "u1", role: "user", text: "Edited instruction" },
		]);
	});
});

describe("system prompt & tail-retaining budget", () => {
	test("uses direct imperative system prompt without persona framing and appends current system prompt", () => {
		assert.equal(/you are\b/i.test(RECAP_IMPERATIVE_PROMPT), false);

		const req = buildRecapRequest({
			turns: [
				{ role: "user", text: "Implement recap extension" },
				{ role: "assistant", text: "Done." },
			],
			currentSystemPrompt: "Project: dotfiles-agents\nMode: ro/rw",
			contextWindow: 128_000,
			maxOutputTokens: 512,
		});

		assert.equal(req.truncated, false);
		assert.equal(req.keptTurns, 2);
		assert.ok(req.systemPrompt.startsWith(RECAP_IMPERATIVE_PROMPT));
		assert.ok(
			req.systemPrompt.includes(
				"<current_system_prompt>\nProject: dotfiles-agents\nMode: ro/rw\n</current_system_prompt>",
			),
		);
		assert.match(req.prompt, /<user>\nImplement recap extension\n<\/user>/);
		assert.match(req.prompt, /<assistant>\nDone\.\n<\/assistant>/);
	});

	test("retains from the end and drops older turns when contextWindow cannot hold full conversation", () => {
		const turns = [
			{ role: "user", text: `OLDEST_TURN ${"alpha ".repeat(80)}` },
			{ role: "assistant", text: `MIDDLE_TURN ${"beta ".repeat(80)}` },
			{ role: "user", text: "LATEST_USER_TURN: finalize tests" },
			{ role: "assistant", text: "LATEST_ASSISTANT_TURN: all tests green" },
		];

		const retained = retainConversationFromEnd(turns, 80);
		assert.equal(retained.truncated, true);
		assert.ok(retained.prompt.includes("LATEST_USER_TURN: finalize tests"));
		assert.ok(retained.prompt.includes("LATEST_ASSISTANT_TURN: all tests green"));
		assert.equal(retained.prompt.includes("OLDEST_TURN"), false);
	});

	test("tail-slices a single huge turn without splitting surrogate pairs or CJK characters", () => {
		const huge = `${"🚀中文前缀".repeat(200)}TAIL_MARKER_END`;
		const sliced = sliceTextFromEndToTokenBudget(huge, 20);
		assert.ok(sliced.startsWith("…"));
		assert.ok(sliced.endsWith("TAIL_MARKER_END"));
		assert.ok(estimateTokens(sliced) <= 20);
		// Ensure no lone UTF-16 surrogates exist
		assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(sliced), false);
	});

	test("caps huge currentSystemPrompt on small context windows so recent conversation is preserved", () => {
		const giantSystemPrompt = `SYS_HEAD ${"system rule line\n".repeat(1000)} SYS_TAIL`;
		const req = buildRecapRequest({
			turns: [
				{ role: "user", text: "OLD_MSG ".repeat(200) },
				{ role: "user", text: "RECENT_GOAL: fix top-right border spinner" },
			],
			currentSystemPrompt: giantSystemPrompt,
			contextWindow: 600,
			maxOutputTokens: 128,
		});

		assert.ok(req.prompt.includes("RECENT_GOAL: fix top-right border spinner"));
		assert.ok(req.systemPrompt.includes("<current_system_prompt>"));
		const totalTokens = estimateTokens(req.systemPrompt) + estimateTokens(req.prompt);
		assert.ok(totalTokens <= 600);
	});
});

describe("parseRecapResponse & JSONL recap cache", () => {
	test("parses XML tags, JSON fallback, and labeled lines while sanitizing single-line output", () => {
		assert.deepEqual(
			parseRecapResponse("<name>  \"Recap\nExtension\" </name>\n<description>Summarizes\tsessions.</description>"),
			{ name: "Recap Extension", description: "Summarizes sessions." },
		);

		assert.deepEqual(
			parseRecapResponse('```json\n{"name":"Auth Fix","description":"Fixed OAuth token refresh."}\n```'),
			{ name: "Auth Fix", description: "Fixed OAuth token refresh." },
		);

		assert.deepEqual(
			parseRecapResponse("Name: Worktree Setup\nDescription: Created isolated git worktree."),
			{ name: "Worktree Setup", description: "Created isolated git worktree." },
		);

		assert.deepEqual(
			parseRecapResponse("<name>Multiline Desc</name>\n<description>\n  First line\twith tab.\n\n  Second line. \n</description>"),
			{ name: "Multiline Desc", description: "First line with tab.\nSecond line." },
		);

		assert.equal(parseRecapResponse("<name>   </name><description>x</description>"), undefined);
	});

	test("reads latest recap description from JSONL and caches by stat", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-recap-unit-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const file = join(dir, "session.jsonl");
		const lines = [
			JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-20T00:00:00Z", cwd: dir }),
			JSON.stringify({
				type: "custom",
				id: "r1",
				parentId: null,
				timestamp: "2026-12-20T00:00:01Z",
				customType: RECAP_CUSTOM_TYPE,
				data: { name: "First", description: "First summary", updatedAt: "2026-12-20T00:00:01Z" },
			}),
			JSON.stringify({
				type: "custom",
				id: "r2",
				parentId: "r1",
				timestamp: "2026-12-20T00:00:02Z",
				customType: RECAP_CUSTOM_TYPE,
				data: { name: "Second", description: "Updated summary", updatedAt: "2026-12-20T00:00:02Z" },
			}),
		];
		writeFileSync(file, `${lines.join("\n")}\n`);

		assert.equal(await readRecapDescriptionFromFile(file), "Updated summary");

		const cache = new RecapDescriptionCache();
		assert.equal(await cache.get(file), "Updated summary");

		const entries = lines.slice(1).map((l) => JSON.parse(l));
		assert.equal(hasRecapEntry(entries), true);
		assert.equal(getLatestRecap(entries)?.name, "Second");
		assert.equal(getLatestRecap(entries)?.description, "Updated summary");
	});
});
