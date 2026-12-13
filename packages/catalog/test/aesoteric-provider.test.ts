import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { aesotericModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

/** Row mirrors live `GET https://api.aesoteric.ai/v1/models` (2026-12-13). */
const DEEPSEEK_ROW = {
	id: "DeepSeek-V4.1-Flash-1017-aeso",
	object: "model",
	created: 1677610602,
	owned_by: "openai",
	description:
		"Abliterated reasoning model with tool calling and image input. Built on DeepSeek V4.1 Flash for coding agents and apps that need unrestricted answers.",
	pricing: {
		prompt: "0.00000032",
		input_cache_read: "0.000000008",
		completion: "0.00000131",
	},
	context_length: 1048576,
	max_completion_tokens: 1048576,
	architecture: {
		input_modalities: ["text", "image"],
		output_modalities: ["text"],
	},
	reasoning: {
		supported_efforts: ["none", "low", "medium", "high", "xhigh", "max"],
		default_effort: "none",
		mandatory: false,
	},
	zero_data_retention: true,
};

async function discover(data: Record<string, unknown>[], apiKey?: string) {
	const requests: { url: string; authorization: string | null }[] = [];
	const fetch: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
		requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return Response.json({ object: "list", data });
	};
	const specs = await aesotericModelManagerOptions({ apiKey, fetch }).fetchDynamicModels?.();
	return { requests, models: (specs ?? []).map(spec => buildModel(spec)) };
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("Aesoteric discovery", () => {
	test("maps live /v1/models pricing, modalities, effort ladder, and output ceiling", async () => {
		const { requests, models } = await discover([DEEPSEEK_ROW], "sk-aeso-test");

		expect(requests).toEqual([{ url: "https://api.aesoteric.ai/v1/models", authorization: "Bearer sk-aeso-test" }]);
		const model = models.find(item => item.id === DEEPSEEK_ROW.id);
		expect(model).toMatchObject({
			name: "DeepSeek V4.1 Flash 1017 Abliterated",
			input: ["text", "image"],
			contextWindow: 1048576,
			maxTokens: 131072,
			reasoning: true,
			cost: { input: 0.32, output: 1.31, cacheRead: 0.008, cacheWrite: 0 },
			identity: { class: "deepseek", family: "flash", revision: "4.1.0" },
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
				requiresEffort: false,
			},
		});
		expect(model?.compat).toMatchObject({
			reasoningDisableMode: "none-effort",
			supportsStore: false,
		});
		expect(model?.compat?.stripImageInput).not.toBe(true);
	});

	test("discovery HTTP request works without an Authorization header when no key is passed", async () => {
		const { requests, models } = await discover([DEEPSEEK_ROW]);

		expect(requests).toEqual([{ url: "https://api.aesoteric.ai/v1/models", authorization: null }]);
		expect(models.map(model => model.id)).toEqual([DEEPSEEK_ROW.id]);
	});

	test("partial pricing preserves omitted seed legs and explicit zero overrides stale rates", async () => {
		const { models: partialModels } = await discover([
			{
				...DEEPSEEK_ROW,
				pricing: { prompt: "0.0000004" },
			},
		]);
		expect(partialModels[0]?.cost).toEqual({ input: 0.4, output: 1.31, cacheRead: 0.008, cacheWrite: 0 });

		const { models: freeModels } = await discover([
			{
				...DEEPSEEK_ROW,
				pricing: { prompt: "0", completion: "0", input_cache_read: "0" },
			},
		]);
		expect(freeModels[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	test("a minimal row without optional fields falls back to its seed values", async () => {
		const { models } = await discover([{ id: DEEPSEEK_ROW.id, object: "model" }]);

		expect(models[0]).toMatchObject({
			name: "DeepSeek V4.1 Flash 1017 Abliterated",
			input: ["text", "image"],
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 0.32, output: 1.31, cacheRead: 0.008, cacheWrite: 0 },
			thinking: {
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			},
		});
	});

	test("mandatory reasoning and non-reasoning rows follow the live metadata", async () => {
		const { models } = await discover([
			{
				...DEEPSEEK_ROW,
				id: "aesoteric-test-mandatory",
				max_completion_tokens: 262144,
				reasoning: { supported_efforts: ["low", "high", "max"], default_effort: "high", mandatory: true },
				architecture: { input_modalities: ["text"], output_modalities: ["text"] },
			},
			{
				...DEEPSEEK_ROW,
				id: "aesoteric-test-plain",
				reasoning: { supported_efforts: ["none"], default_effort: "none", mandatory: false },
			},
		]);

		const mandatory = models.find(model => model.id === "aesoteric-test-mandatory");
		expect(mandatory?.input).toEqual(["text"]);
		expect(mandatory?.maxTokens).toBe(262144);
		expect(mandatory?.thinking).toMatchObject({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.High,
			requiresEffort: true,
		});

		const plain = models.find(model => model.id === "aesoteric-test-plain");
		expect(plain?.reasoning).toBe(false);
		expect(plain?.thinking).toBeUndefined();
	});

	test("abliterated reasoning is not carried to the base DeepSeek host", () => {
		const target = { provider: "deepseek", api: "openai-completions", id: "deepseek-v4.1-flash" };
		const source = { provider: "aesoteric", api: "openai-completions", model: DEEPSEEK_ROW.id };

		expect(carriesReasoning(source, target)).toBe(false);
	});

	test("bundled catalog contains the seed and live discovery replaces stale rows while filtering non-text outputs", async () => {
		const bundled = getBundledModels("aesoteric").find(model => model.id === DEEPSEEK_ROW.id);
		expect(bundled).toBeDefined();
		expect(bundled?.cost).toEqual({ input: 0.32, output: 1.31, cacheRead: 0.008, cacheWrite: 0 });
		expect(bundled?.maxTokens).toBe(131072);

		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-aesoteric-"));
		const fetch: FetchImpl = async () =>
			Response.json({
				object: "list",
				data: [
					{
						...DEEPSEEK_ROW,
						id: "Aesoteric-Next-Model",
						max_completion_tokens: 65536,
						architecture: { input_modalities: ["text"], output_modalities: ["text"] },
					},
					{
						id: "Aesoteric-Image-Only",
						object: "model",
						architecture: { input_modalities: ["text"], output_modalities: ["image"] },
					},
				],
			});
		const { models } = await resolveProviderModels(
			{
				...aesotericModelManagerOptions({ apiKey: "sk-aeso-test", fetch }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);
		expect(models.map(model => model.id)).toEqual(["Aesoteric-Next-Model"]);
		expect(models[0]?.maxTokens).toBe(65536);
	});
});
