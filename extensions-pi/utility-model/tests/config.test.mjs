import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	clampUtilityThinkingLevel,
	isConfigured,
	isValidModelRef,
	parseConfigData,
	readUtilityModelConfig,
	resolveEffectiveConfig,
	splitModelRef,
	supportedThinkingLevels,
	writeUtilityModelConfig,
} from "../config.ts";

const base = mkdtempSync(join(tmpdir(), "pi-utility-model-config-test-"));

test.after(() => {
	rmSync(base, { recursive: true, force: true });
});

test("missing or empty config cleanly resolves to unset without warning", () => {
	const missing = readUtilityModelConfig(join(base, "absent.json"));
	assert.deepEqual(missing, { config: {} });
	assert.equal(isConfigured(missing.config), false);

	const emptyPath = join(base, "empty.json");
	writeFileSync(emptyPath, "{}\n");
	assert.deepEqual(readUtilityModelConfig(emptyPath), { config: {} });

	const blankPath = join(base, "blank.json");
	writeFileSync(blankPath, "   \n");
	assert.deepEqual(readUtilityModelConfig(blankPath), { config: {} });

	assert.deepEqual(parseConfigData({ model: "", thinkingLevel: "" }, "test"), { config: {} });
	assert.deepEqual(parseConfigData({ model: null, thinkingLevel: null }, "test"), { config: {} });
});

test("valid paired config loads cleanly, including slash-containing model IDs", () => {
	const path = join(base, "valid.json");
	writeUtilityModelConfig(path, { model: "openrouter/google/gemini-2.5-flash", thinkingLevel: "low" });
	const loaded = readUtilityModelConfig(path);
	assert.equal(loaded.warning, undefined);
	assert.deepEqual(loaded.config, { model: "openrouter/google/gemini-2.5-flash", thinkingLevel: "low" });
	assert.equal(isConfigured(loaded.config), true);
	assert.deepEqual(splitModelRef(loaded.config.model), {
		provider: "openrouter",
		modelId: "google/gemini-2.5-flash",
	});
});

test("hand-edited config with model but missing thinkingLevel warns and clears to unset", () => {
	const path = join(base, "model-only.json");
	writeFileSync(path, JSON.stringify({ model: "cpa/gemini-2.5-flash" }));
	const loaded = readUtilityModelConfig(path);
	assert.deepEqual(loaded.config, {});
	assert.match(loaded.warning ?? "", /sets "model" without "thinkingLevel"/);
	assert.match(loaded.warning ?? "", /cleared/);
});

test("hand-edited config with thinkingLevel only, invalid values, unknown keys, or bad JSON warns and clears", () => {
	for (const [label, content, expectedPattern] of [
		["thinking-only", JSON.stringify({ thinkingLevel: "low" }), /sets "thinkingLevel" without "model"/],
		["bad-model", JSON.stringify({ model: "no-slash", thinkingLevel: "low" }), /invalid "model"/],
		["space-model", JSON.stringify({ model: "a/b c", thinkingLevel: "low" }), /invalid "model"/],
		["bad-thinking", JSON.stringify({ model: "a/b", thinkingLevel: "ultra" }), /invalid "thinkingLevel"/],
		["unknown-key", JSON.stringify({ model: "a/b", thinkingLevel: "low", extra: 1 }), /unknown key/],
		["array", "[]", /JSON object/],
		["bad-json", "{not json", /not valid JSON/],
	]) {
		const path = join(base, `${label}.json`);
		writeFileSync(path, content);
		const loaded = readUtilityModelConfig(path);
		assert.deepEqual(loaded.config, {}, `${label} should clear config`);
		assert.match(loaded.warning ?? "", expectedPattern, `${label} should warn`);
	}
});

test("writeUtilityModelConfig writes {} when cleared and creates missing parent directories", () => {
	const path = join(base, "nested", "dir", "utility-model.json");
	writeUtilityModelConfig(path, { model: "cpa/fast", thinkingLevel: "minimal" });
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { model: "cpa/fast", thinkingLevel: "minimal" });

	writeUtilityModelConfig(path, {});
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {});
	assert.deepEqual(readUtilityModelConfig(path), { config: {} });
});

test("resolveEffectiveConfig applies CLI flags over file while enforcing paired rule", () => {
	const emptyPath = join(base, "flag-empty.json");
	writeUtilityModelConfig(emptyPath, {});

	// Both flags valid
	const both = resolveEffectiveConfig(emptyPath, { model: "cpa/fast", thinkingLevel: "low" });
	assert.equal(both.warning, undefined);
	assert.deepEqual(both.config, { model: "cpa/fast", thinkingLevel: "low" });

	// --utility-model without thinkingLevel on empty file -> warns and clears
	const modelOnly = resolveEffectiveConfig(emptyPath, { model: "cpa/fast" });
	assert.deepEqual(modelOnly.config, {});
	assert.match(modelOnly.warning ?? "", /requires --utility-thinking/);

	// --utility-thinking without model on empty file -> warns and clears
	const thinkingOnly = resolveEffectiveConfig(emptyPath, { thinkingLevel: "low" });
	assert.deepEqual(thinkingOnly.config, {});
	assert.match(thinkingOnly.warning ?? "", /requires a configured model/);

	// With paired file, CLI flag can override either half
	const pairedPath = join(base, "flag-paired.json");
	writeUtilityModelConfig(pairedPath, { model: "cpa/fast", thinkingLevel: "low" });
	assert.deepEqual(resolveEffectiveConfig(pairedPath, { thinkingLevel: "off" }), {
		config: { model: "cpa/fast", thinkingLevel: "off" },
	});
	assert.deepEqual(resolveEffectiveConfig(pairedPath, { model: "cpa/other" }), {
		config: { model: "cpa/other", thinkingLevel: "low" },
	});
});

test("model ref validation and thinking-level clamping match Pi semantics", () => {
	assert.equal(isValidModelRef("a/b"), true);
	assert.equal(isValidModelRef("openrouter/google/gemini-2.5-flash"), true);
	assert.equal(isValidModelRef("/b"), false);
	assert.equal(isValidModelRef("a/"), false);
	assert.equal(isValidModelRef("a"), false);
	assert.equal(isValidModelRef("a/b "), false);

	assert.deepEqual(supportedThinkingLevels({ reasoning: false }), ["off"]);
	assert.equal(clampUtilityThinkingLevel({ reasoning: false }, "high"), "off");

	const noOff = { reasoning: true, thinkingLevelMap: { off: null, minimal: null } };
	assert.deepEqual(supportedThinkingLevels(noOff), ["low", "medium", "high"]);
	assert.equal(clampUtilityThinkingLevel(noOff, "off"), "low");
	assert.equal(clampUtilityThinkingLevel(noOff, "xhigh"), "high");
});
