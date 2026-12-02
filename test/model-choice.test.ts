import assert from "node:assert/strict";
import { test } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelResolution } from "../src/config.ts";
import { findModel, validateModelChoice } from "../src/model-choice.ts";

function model(provider: string, id: string, options: { reasoning?: boolean; levels?: string[]; omitted?: string[] } = {}): Model<any> {
	const thinkingLevelMap: Record<string, string | null> = {};
	for (const level of options.levels ?? []) thinkingLevelMap[level] = level;
	for (const level of options.omitted ?? []) thinkingLevelMap[level] = null;
	return { provider, id, name: id, reasoning: options.reasoning ?? false, thinkingLevelMap } as Model<any>;
}

const request = (value: string): ModelResolution => ({ model: value, source: "request", exact: true });

test("an exact provider/model-id is found and a bare id is only accepted when unique", () => {
	const models = [model("a", "shared"), model("b", "shared"), model("a", "only"), model("c", "x/y")];
	assert.equal(findModel(models, "a/only").model?.provider, "a");
	assert.equal(findModel(models, "c/x/y").model?.id, "x/y");
	assert.equal(findModel(models, "only").model?.provider, "a");
	assert.match(findModel(models, "shared").error ?? "", /ambiguous across providers.*a\/shared.*b\/shared/);
	assert.equal(findModel(models, "a/missing").error, undefined);
	assert.equal(findModel(models, "a/missing").model, undefined);
});

test("an unavailable exact model fails and names the request, with no fallback", () => {
	const result = validateModelChoice(request("provider/missing"), { models: [model("other", "model")] });
	assert.equal(result.model, "provider/missing");
	assert.match(result.error ?? "", /Unknown model "provider\/missing".*not available/);
});

test("a resolution error is preserved", () => {
	const failed: ModelResolution = { source: "request", error: "already failed" };
	assert.equal(validateModelChoice(failed, { models: [] }).error, "already failed");
});

test("reasoning is validated against the target model instead of being clamped", () => {
	const models = [model("a", "reasoning", { reasoning: true, levels: ["off", "minimal", "low", "medium", "high"], omitted: ["xhigh", "max"] })];
	assert.equal(validateModelChoice(request("a/reasoning"), { models, reasoning: "high" }).error, undefined);
	const unsupported = validateModelChoice(request("a/reasoning"), { models, reasoning: "max" });
	assert.match(unsupported.error ?? "", /does not support reasoning level "max".*off, minimal, low, medium, high/);

	const noReasoning = validateModelChoice({ model: "a/plain", source: "request" }, { models: [model("a", "plain")], reasoning: "low" });
	assert.match(noReasoning.error ?? "", /does not support reasoning level "low".*Supported: off/);
	assert.equal(validateModelChoice({ model: "a/plain", source: "request" }, { models: [model("a", "plain")], reasoning: "off" }).error, undefined);
});

test("an inherited model is used to validate reasoning", () => {
	const inherited = model("a", "parent", { reasoning: true, levels: ["off", "low", "high"] });
	assert.equal(validateModelChoice({ source: "inherit" }, { models: [], inherited, reasoning: "low" }).error, undefined);
	assert.match(
		validateModelChoice({ source: "inherit" }, { models: [], inherited, reasoning: "max" }).error ?? "",
		/does not support reasoning level "max"/,
	);
	assert.match(validateModelChoice({ source: "inherit" }, { models: [], reasoning: "high" }).error ?? "", /no model is selected/);
});

test("config and agent model errors name their layer", () => {
	assert.match(
		validateModelChoice({ model: "a/missing", source: "frontmatter" }, { models: [] }).error ?? "",
		/from the agent file/,
	);
	assert.match(
		validateModelChoice({ model: "a/missing", source: "default-mapping" }, { models: [] }).error ?? "",
		/from agentModels\["\*"\]/,
	);
});
