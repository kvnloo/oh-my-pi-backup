import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PromptCacheStatus } from "../src/modes/view-model/status-line/host";
import { computeIdleCompactionDelayMs, evaluateIdleCompactionGate } from "../src/session/compaction/idle-gate";
import { cfgCompaction, type CompactionSettings } from "../src/session/context-settings";

const persistent = buildModel({
	id: "gpt-5.5",
	name: "Codex",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: null,
	maxTokens: null,
});
function providerModel(provider: string, id: string, baseUrl: string) {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

const hosted = providerModel("compat", "team/chat", "https://api.example.test/v1");
const local = { ...hosted, baseUrl: "http://127.0.0.1:8000/v1" };

const nowMs = 20_000_000;
const settings: CompactionSettings = {
	...cfgCompaction.get(Settings.isolated({})),
	idleThresholdTokens: 100,
	idleMethodOrder: ["handoff", "shake"],
};
const base = { model: undefined, settings, contextTokens: 100, nowMs };
const timer = { ...base, mode: "idle-timer" } as const;
const resume = { ...base, mode: "cold-resume", isUserTurn: true, lastAssistantTimestamp: nowMs - 300_000 } as const;
const warm: PromptCacheStatus = {
	state: "warm",
	tier: "long",
	touchedAt: nowMs - 400_000,
	cachedTokens: 100,
	nextTokens: 100,
	inferred: false,
};

describe("idle compaction gate", () => {
	for (const input of [timer, resume]) {
		it(`${input.mode} checks settings, persistence, and context size before allowing work`, () => {
			expect(
				evaluateIdleCompactionGate({
					...input,
					settings: { ...settings, idleEnabled: false, idleThresholdTokens: 0 },
				}),
			).toEqual({ shouldRun: false, reason: "disabled" });
			expect(
				evaluateIdleCompactionGate({
					...input,
					model: persistent,
					settings: { ...settings, idleThresholdTokens: 0 },
				}),
			).toEqual({ shouldRun: false, reason: "invalid-threshold" });
			expect(evaluateIdleCompactionGate({ ...input, model: persistent, contextTokens: 99 })).toEqual({
				shouldRun: false,
				reason: "persistent-cache",
			});
			expect(evaluateIdleCompactionGate({ ...input, contextTokens: 99 })).toEqual({
				shouldRun: false,
				reason: "below-threshold",
			});
		});
	}

	it.each([timer, resume])("preserves reusable local and self-hosted prefixes during $mode", input => {
		expect(evaluateIdleCompactionGate({ ...input, model: local })).toEqual({
			shouldRun: false,
			reason: "local-endpoint",
		});
		expect(evaluateIdleCompactionGate({ ...input, model: { ...hosted, providerType: "vllm" } })).toEqual({
			shouldRun: false,
			reason: "local-endpoint",
		});
	});

	it("applies the most specific model or provider override without disabling other providers", () => {
		const configured = cfgCompaction.get(
			Settings.isolated({
				"compaction.idleThresholdTokens": 100,
				"compaction.idleModelOverrides": {
					"compat/*": false,
					"compat/team/*": true,
					"compat/team/chat": false,
					"compat/team/cleared": null,
				},
			}),
		);
		const input = { ...resume, settings: configured };
		expect(evaluateIdleCompactionGate({ ...input, model: hosted }).shouldRun).toBe(false);
		expect(evaluateIdleCompactionGate({ ...input, model: { ...hosted, id: "general" } }).shouldRun).toBe(false);
		expect(evaluateIdleCompactionGate({ ...input, model: { ...local, id: "team/cleared" } }).shouldRun).toBe(true);
		expect(evaluateIdleCompactionGate({ ...input, model: { ...hosted, provider: "other" } }).shouldRun).toBe(true);
	});

	it("allows explicit opt-in on Codex but respects the global off switch", () => {
		const input = {
			...resume,
			model: persistent,
			settings: { ...settings, idleModelOverrides: { "openai-codex/*": true } },
		};
		expect(evaluateIdleCompactionGate(input).shouldRun).toBe(true);
		expect(
			evaluateIdleCompactionGate({ ...input, settings: { ...input.settings, idleEnabled: false } }).shouldRun,
		).toBe(false);
	});

	it("arms the warm-prefix fallback only when the preferred Spotlight method is unavailable", () => {
		const mixed: CompactionSettings = {
			...settings,
			idleMethodOrder: ["spotlight", "remote"],
			remoteEndpoint: "https://example.test/compact",
		};
		expect(evaluateIdleCompactionGate({ ...timer, settings: mixed })).toEqual({
			shouldRun: false,
			reason: "no-eligible-methods",
		});
		expect(evaluateIdleCompactionGate({ ...timer, settings: mixed, spotlightAvailable: () => false })).toEqual({
			shouldRun: true,
			mode: "idle-timer",
			methods: ["remote"],
			delayMs: 300_000,
			contextTokens: 100,
			thresholdTokens: 100,
		});
	});

	it.each([
		["OpenAI legacy", providerModel("openai", "gpt-5.4", "https://api.openai.com/v1"), 600],
		["OpenAI GPT-5.5+", providerModel("openai", "gpt-5.5", "https://api.openai.com/v1"), 1800],
		["Azure GPT-5.6+", providerModel("azure", "gpt-5.6", "https://my-resource.openai.azure.com/openai/v1"), 1800],
		["Cerebras", providerModel("cerebras", "zai-glm-4.7", "https://api.cerebras.ai/v1"), 3600],
		["Together", providerModel("together", "openai/gpt-oss-120b", "https://api.together.xyz/v1"), 3600],
		["Groq", providerModel("groq", "openai/gpt-oss-120b", "https://api.groq.com/openai/v1"), 7200],
		["DeepSeek", providerModel("deepseek", "deepseek-v4-pro", "https://api.deepseek.com/v1"), 10800],
	] as const)("%s uses its catalog delay on idle and resume", (_name, model, seconds) => {
		expect(evaluateIdleCompactionGate({ ...timer, model })).toMatchObject({
			shouldRun: true,
			delayMs: seconds * 1000,
		});
		const lastAssistantTimestamp = nowMs - seconds * 1000;
		expect(
			evaluateIdleCompactionGate({ ...resume, model, lastAssistantTimestamp: lastAssistantTimestamp + 1 }),
		).toEqual({
			shouldRun: false,
			reason: "below-timeout",
		});
		expect(evaluateIdleCompactionGate({ ...resume, model, lastAssistantTimestamp })).toMatchObject({
			shouldRun: true,
			coldReason: "idle-timeout",
		});
	});

	it.each([
		["a routed OpenAI model", providerModel("openrouter", "openai/gpt-5.6", "https://openrouter.ai/api/v1")],
		["a custom endpoint using the OpenAI provider id", providerModel("openai", "gpt-5.6", "https://example.test/v1")],
		["an Azure lookalike hostname", providerModel("azure", "gpt-5.6", "https://notopenai.azure.com/openai/v1")],
	] as const)("keeps the five-minute fallback for %s", (_name, model) => {
		expect(evaluateIdleCompactionGate({ ...timer, model })).toMatchObject({ shouldRun: true, delayMs: 300_000 });
	});

	it("lets the provider delay outlast a guessed expiry but not a failed refresh", () => {
		const model = providerModel("groq", "openai/gpt-oss-120b", "https://api.groq.com/openai/v1");
		const touchedAt = nowMs - 600_000;
		const expired: PromptCacheStatus = {
			...warm,
			touchedAt,
			state: "cold",
			reason: { kind: "expired", at: touchedAt + 300_000 },
		};
		expect(
			evaluateIdleCompactionGate({
				...timer,
				model,
				promptCacheEntry: { tier: "long", touchedAt: nowMs, ttlMs: 300_000 },
			}),
		).toMatchObject({ shouldRun: true, delayMs: 7_200_000 });
		const input = { ...resume, model, lastAssistantTimestamp: undefined, promptCacheStatus: expired };
		expect(evaluateIdleCompactionGate(input)).toEqual({ shouldRun: false, reason: "below-timeout" });
		expect(evaluateIdleCompactionGate({ ...input, nowMs: touchedAt + 7_200_000 })).toMatchObject({
			shouldRun: true,
			coldReason: "idle-timeout",
		});
		expect(
			evaluateIdleCompactionGate({
				...input,
				promptCacheStatus: { ...expired, reason: { kind: "refresh-missed" } },
			}),
		).toMatchObject({
			shouldRun: true,
			coldReason: "refresh-missed",
		});
	});

	it("honors an explicitly configured delay even on a provider with a longer default", () => {
		const model = providerModel("deepseek", "deepseek-v4-pro", "https://api.deepseek.com");
		const configured = { ...settings, idleTimeoutSeconds: 120 };
		expect(evaluateIdleCompactionGate({ ...timer, model, settings: configured })).toMatchObject({
			shouldRun: true,
			delayMs: 120_000,
		});
		expect(
			evaluateIdleCompactionGate({
				...resume,
				model,
				settings: configured,
				lastAssistantTimestamp: nowMs - 120_000,
			}),
		).toMatchObject({
			shouldRun: true,
			coldReason: "idle-timeout",
		});
	});

	it("omits unavailable Spotlight from cold-resume methods and skips if that leaves none", () => {
		expect(
			evaluateIdleCompactionGate({
				...resume,
				spotlightAvailable: () => false,
				settings: { ...settings, idleMethodOrder: ["spotlight", "shake"] },
			}),
		).toEqual({
			shouldRun: true,
			mode: "cold-resume",
			methods: ["shake"],
			coldReason: "idle-timeout",
			contextTokens: 100,
			thresholdTokens: 100,
		});
		expect(
			evaluateIdleCompactionGate({
				...resume,
				spotlightAvailable: () => false,
				settings: { ...settings, idleMethodOrder: ["spotlight"] },
			}),
		).toEqual({ shouldRun: false, reason: "no-eligible-methods" });
	});

	it("schedules live long entries five seconds before the warmer would refresh, immediately if already due", () => {
		const entry = { tier: "long", touchedAt: nowMs - 100_000, ttlMs: 3_600_000 } as const;
		expect(evaluateIdleCompactionGate({ ...timer, promptCacheEntry: entry })).toMatchObject({
			shouldRun: true,
			delayMs: 3_135_000,
		});
		expect(computeIdleCompactionDelayMs(entry, 300, entry.touchedAt + entry.ttlMs - 1)).toBe(0);
		expect(computeIdleCompactionDelayMs(entry, 300, entry.touchedAt + entry.ttlMs)).toBe(300_000);
	});

	it("clamps the configured delay for short or missing entries", () => {
		expect(computeIdleCompactionDelayMs({ tier: "short", touchedAt: nowMs, ttlMs: 300_000 }, 10, nowMs)).toBe(60_000);
		expect(computeIdleCompactionDelayMs(undefined, 7200, nowMs)).toBe(3_600_000);
	});

	it("skips non-user turns and still-warm entries even after the timeout", () => {
		expect(evaluateIdleCompactionGate({ ...resume, isUserTurn: false })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
		for (const inferred of [false, true]) {
			expect(evaluateIdleCompactionGate({ ...resume, promptCacheStatus: { ...warm, inferred } })).toEqual({
				shouldRun: false,
				reason: "cache-warm",
			});
		}
	});

	for (const reason of [{ kind: "expired", at: nowMs }, { kind: "refresh-missed" }] as const) {
		it(`uses ${reason.kind} as a cold trigger without a last-assistant timestamp`, () => {
			expect(
				evaluateIdleCompactionGate({
					...resume,
					lastAssistantTimestamp: undefined,
					promptCacheStatus: { ...warm, state: "cold", reason },
				}),
			).toMatchObject({ shouldRun: true, coldReason: reason.kind });
		});
	}

	it("runs a switched submission below the idle threshold once the model's own compaction trigger is crossed", () => {
		const under = { ...resume, contextTokens: 99, compactionTriggerTokens: 50 };
		expect(evaluateIdleCompactionGate({ ...under, modelSwitched: true })).toMatchObject({
			shouldRun: true,
			methods: ["shake"],
			coldReason: "model-switch",
			thresholdTokens: 50,
		});
		expect(evaluateIdleCompactionGate(under)).toEqual({ shouldRun: false, reason: "below-threshold" });
	});

	it("does not compact on a switch to Codex unless the destination needs headroom", () => {
		const switchToCodex = { ...resume, model: persistent, lastAssistantTimestamp: nowMs, modelSwitched: true };
		expect(evaluateIdleCompactionGate(switchToCodex)).toEqual({ shouldRun: false, reason: "persistent-cache" });
		const switched = { ...switchToCodex, compactionTriggerTokens: 100 };
		expect(evaluateIdleCompactionGate(switched)).toMatchObject({
			shouldRun: true,
			methods: ["shake"],
			coldReason: "model-switch",
		});
		expect(evaluateIdleCompactionGate({ ...switched, promptCacheStatus: warm })).toEqual({
			shouldRun: false,
			reason: "cache-warm",
		});
		expect(evaluateIdleCompactionGate({ ...switched, promptCacheStatus: { ...warm, inferred: true } })).toMatchObject(
			{
				shouldRun: true,
				coldReason: "model-switch",
			},
		);
		expect(evaluateIdleCompactionGate({ ...switched, contextTokens: 99 })).toEqual({
			shouldRun: false,
			reason: "below-threshold",
		});
		expect(evaluateIdleCompactionGate({ ...switched, model: undefined, isUserTurn: false })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
		expect(
			evaluateIdleCompactionGate({ ...switched, settings: { ...settings, idleMethodOrder: ["handoff"] } }),
		).toEqual({ shouldRun: false, reason: "no-eligible-methods" });
	});

	const modelSwitch: PromptCacheStatus = { ...warm, state: "cold", reason: { kind: "model", from: "old", to: "new" } };
	for (const promptCacheStatus of [modelSwitch, undefined]) {
		it(`${promptCacheStatus ? "a stale model cache mismatch" : "an unknown cache status"} alone requires a full idle interval`, () => {
			const input = { ...resume, promptCacheStatus };
			expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: undefined })).toEqual({
				shouldRun: false,
				reason: "below-timeout",
			});
			expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: nowMs - 299_999 })).toEqual({
				shouldRun: false,
				reason: "below-timeout",
			});
			expect(evaluateIdleCompactionGate(input)).toMatchObject({ shouldRun: true, coldReason: "idle-timeout" });
		});
	}
});
