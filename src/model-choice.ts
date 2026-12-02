import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "./agents.ts";
import type { ModelResolution, ModelSource } from "./config.ts";

/** The Pi model registry surface this module needs. */
export interface ModelChoiceContext {
	/** Models this Pi can actually run, normally `modelRegistry.getAvailable()`. */
	models: readonly Model<any>[];
	/** The Parent's model, used when the Task inherits instead of naming one. */
	inherited?: Model<any>;
	/** A per-Task reasoning level to validate against the target model. */
	reasoning?: ThinkingLevel;
}

export interface ModelLookup {
	model?: Model<any>;
	error?: string;
}

function fullName(model: Model<any>): string {
	return `${model.provider}/${model.id}`;
}

/**
 * Find a model by exact `provider/model-id`, or by a bare id when it is unique.
 * Unlike Pi's `--model`, there is no fuzzy matching and no custom-id fallback:
 * an unknown id stays unknown so the caller can fail visibly.
 */
export function findModel(models: readonly Model<any>[], id: string): ModelLookup {
	const text = id.trim();
	const full = models.filter((model) => fullName(model) === text);
	if (full.length === 1) return { model: full[0] };
	if (full.length > 1) {
		return { error: `Model "${text}" is ambiguous: ${full.map(fullName).sort().join(", ")}.` };
	}

	const bare = models.filter((model) => model.id === text);
	if (bare.length === 1) return { model: bare[0] };
	if (bare.length > 1) {
		return {
			error: `Model "${text}" is ambiguous across providers: ${bare.map(fullName).sort().join(", ")}. Use an exact provider/model-id.`,
		};
	}

	return {};
}

function sourceLabel(source: ModelSource, role: string | undefined): string {
	switch (source) {
		case "request":
			return role ? `the task model role "${role}"` : "the task model request";
		case "forced":
			return "forceModel";
		case "agent-mapping":
			return "agentModels";
		case "frontmatter":
			return "the agent file";
		case "default-mapping":
			return 'agentModels["*"]';
		case "inherit":
			return "inheritance";
	}
}

/**
 * Validate a resolved model against the models this Pi actually has, and a
 * per-Task reasoning level against that model's capabilities. Pi clamps an
 * unsupported level silently, so an invalid request is rejected here before a
 * child can start on the wrong model or effort.
 */
export function validateModelChoice(resolution: ModelResolution, context: ModelChoiceContext): ModelResolution {
	if (resolution.error) return resolution;

	let target = context.inherited;
	if (resolution.model) {
		const found = findModel(context.models, resolution.model);
		if (found.error) return { ...resolution, error: found.error };
		if (!found.model) {
			if (resolution.source === "request") {
				const role = resolution.role ? ` (role "${resolution.role}")` : "";
				return {
					...resolution,
					error: `Unknown model "${resolution.model}"${role}: it is not available in this Pi. Use a declared role or an exact provider/model-id.`,
				};
			}
			return {
				...resolution,
				error: `Unknown model "${resolution.model}" from ${sourceLabel(resolution.source, resolution.role)}. Fix config.json or the agent file, or omit the model.`,
			};
		}
		target = found.model;
	}

	if (context.reasoning) {
		if (!target) {
			return {
				...resolution,
				error: `Cannot apply reasoning "${context.reasoning}": no model is selected to validate it against.`,
			};
		}
		const supported = getSupportedThinkingLevels(target);
		if (!supported.includes(context.reasoning)) {
			return {
				...resolution,
				error: `Model "${fullName(target)}" does not support reasoning level "${context.reasoning}". Supported: ${supported.join(", ")}.`,
			};
		}
	}

	return resolution;
}
