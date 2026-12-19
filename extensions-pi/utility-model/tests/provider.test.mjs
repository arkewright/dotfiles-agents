import assert from "node:assert/strict";
import { test } from "node:test";
import { createUtilityModelProvider } from "../provider.ts";

function fakeModel(provider, id, options = {}) {
	return {
		provider,
		id,
		name: id,
		api: "openai-completions",
		reasoning: options.reasoning ?? true,
		thinkingLevelMap: options.thinkingLevelMap,
	};
}

function fakeCtx({ mainModel, available, onStreamSimple }) {
	return {
		model: mainModel,
		modelRegistry: {
			getAvailable: () => available,
			streamSimple: (model, context, options) => {
				const result = onStreamSimple ? onStreamSimple(model, context, options) : {
					stopReason: "stop",
					content: [{ type: "text", text: "ok" }],
				};
				return { result: async () => result };
			},
		},
	};
}

test("resolves configured utility model when available", () => {
	const main = fakeModel("cpa", "main-pro");
	const fast = fakeModel("cpa", "fast-mini", { reasoning: true });
	const provider = createUtilityModelProvider({
		getConfig: () => ({ model: "cpa/fast-mini", thinkingLevel: "low" }),
	});

	const resolved = provider.resolve(fakeCtx({ mainModel: main, available: [main, fast] }));
	assert.equal(resolved?.source, "utility");
	assert.equal(resolved?.model, fast);
	assert.equal(resolved?.thinkingLevel, "low");
});

test("falls back to main model when utility config is unset (empty)", () => {
	const main = fakeModel("cpa", "main-pro", { reasoning: true, thinkingLevelMap: { off: null } });
	const provider = createUtilityModelProvider({ getConfig: () => ({}) });

	assert.deepEqual(provider.getConfig(), {});
	const resolved = provider.resolve(fakeCtx({ mainModel: main, available: [main] }));
	assert.equal(resolved?.source, "main");
	assert.equal(resolved?.model, main);
	// Main model disables "off", so default fallbackThinking "off" clamps safely up to "minimal".
	assert.equal(resolved?.thinkingLevel, "minimal");

	// Respects fallbackToMain: false
	assert.equal(provider.resolve(fakeCtx({ mainModel: main, available: [main] }), { fallbackToMain: false }), undefined);
	// No main model either -> undefined
	assert.equal(provider.resolve(fakeCtx({ mainModel: undefined, available: [] })), undefined);
});

test("warns and falls back to main model when configured utility model is unavailable", () => {
	const main = fakeModel("cpa", "main-pro", { reasoning: false });
	const warnings = [];
	const provider = createUtilityModelProvider({
		getConfig: () => ({ model: "cpa/removed-model", thinkingLevel: "low" }),
		onWarning: (msg) => warnings.push(msg),
	});

	const resolved = provider.resolve(fakeCtx({ mainModel: main, available: [main] }));
	assert.equal(resolved?.source, "main");
	assert.equal(resolved?.model, main);
	assert.equal(resolved?.thinkingLevel, "off");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /removed-model/);
});

test("completeText invokes streamSimple without tools, isolates context, and maps thinking levels", async () => {
	const main = fakeModel("cpa", "main-pro");
	const fast = fakeModel("cpa", "fast-mini");
	const calls = [];
	const ctx = fakeCtx({
		mainModel: main,
		available: [main, fast],
		onStreamSimple: (model, context, options) => {
			calls.push({ model, context, options });
			return {
				stopReason: "stop",
				content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "build-app" }],
			};
		},
	});

	let config = { model: "cpa/fast-mini", thinkingLevel: "low" };
	const provider = createUtilityModelProvider({ getConfig: () => config });

	const res1 = await provider.completeText(ctx, {
		systemPrompt: "name it",
		prompt: "cargo build",
		maxTokens: 128,
	});
	assert.equal(res1?.text, "build-app");
	assert.equal(res1?.resolved.source, "utility");
	assert.equal(calls[0].model, fast);
	assert.equal(calls[0].context.systemPrompt, "name it");
	assert.equal(calls[0].context.messages.length, 1);
	assert.equal(calls[0].context.messages[0].content, "cargo build");
	assert.equal(calls[0].options.reasoning, "low");
	assert.equal(calls[0].options.maxTokens, 128);

	// Unset config -> falls back to main model with "off" (reasoning omitted)
	config = {};
	const res2 = await provider.completeText(ctx, { prompt: "summarize" });
	assert.equal(res2?.resolved.source, "main");
	assert.equal(res2?.resolved.thinkingLevel, "off");
	assert.equal(calls[1].model, main);
	assert.equal(calls[1].options.reasoning, undefined);
});

test("completeText surfaces provider errors and returns undefined when no model can be resolved", async () => {
	const provider = createUtilityModelProvider({ getConfig: () => ({}) });
	const noModelCtx = fakeCtx({ mainModel: undefined, available: [] });
	assert.equal(await provider.completeText(noModelCtx, { prompt: "hi" }), undefined);

	const main = fakeModel("cpa", "main-pro");
	const errCtx = fakeCtx({
		mainModel: main,
		available: [main],
		onStreamSimple: () => ({ stopReason: "error", errorMessage: "rate limited", content: [] }),
	});
	await assert.rejects(() => provider.completeText(errCtx, { prompt: "hi" }), /rate limited/);
});
