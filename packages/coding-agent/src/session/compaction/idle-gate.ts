import type { Model } from "@oh-my-pi/pi-ai";
import { isCatalogEndpointUrl } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { isPromptCachePersistent } from "@oh-my-pi/pi-catalog/compat/prompt-cache-persistent";
import { endpointTypes } from "@oh-my-pi/pi-catalog/compat/providers";
import { hasLocalLoopbackBaseUrl } from "@oh-my-pi/pi-catalog/hosts";
import { matchModelSelectorKey } from "../../config/model-selector";
import type { PromptCacheStatus } from "../../modes/view-model/status-line/host";
import { getCacheWarmingDelayMs, type PromptCacheEntry } from "../cache-warmer";
import type { CompactionSettings } from "../context-settings";
import { resolveIdleCompactionPlan } from "./registry";
import type { CompactionMethod } from "./types";

/** Shortest configured idle interval, independent of cache expiry. */
export const IDLE_COMPACTION_MIN_SECONDS = 60;
/** Longest configured idle interval. */
export const IDLE_COMPACTION_MAX_SECONDS = 3600;
/** Automatic delay for routes without a catalog policy. */
const DEFAULT_IDLE_COMPACTION_SECONDS = 300;
/** Start warm-prefix compaction this far ahead of the scheduled cache refresh. */
export const IDLE_COMPACTION_CACHE_LEAD_MS = 5_000;

/** Session facts needed to schedule a timer or check a returning user turn. */
export type IdleCompactionGateInput = {
	model: Model | undefined;
	settings: CompactionSettings;
	contextTokens: number;
	nowMs?: number;
	spotlightAvailable?: () => boolean;
} & (
	| { mode: "idle-timer"; promptCacheEntry?: PromptCacheEntry }
	| {
			mode: "cold-resume";
			isUserTurn: boolean;
			/** One-shot identity change since the last user submission; independent of observed cache entries. */
			modelSwitched?: boolean;
			/**
			 * The model's own compaction trigger, set when its threshold pass would compact this context.
			 * A switched submission runs from it even below the idle threshold: the threshold pass compacts
			 * anyway, and the prefix-free methods suit a cold target better than its warm-prefix ones.
			 */
			compactionTriggerTokens?: number;
			promptCacheStatus?: PromptCacheStatus;
			lastAssistantTimestamp?: number;
	  }
);

/** First unmet condition preventing this idle compaction path from running. */
export type IdleCompactionGateSkipReason =
	| "disabled"
	| "invalid-threshold"
	| "persistent-cache"
	| "local-endpoint"
	| "below-threshold"
	| "no-eligible-methods"
	| "not-user-turn"
	| "cache-warm"
	| "below-timeout";

type ColdReason = "expired" | "refresh-missed" | "idle-timeout" | "model-switch";

/** The ordered methods to try at this trigger point, or why it was skipped. */
export type IdleCompactionGateDecision =
	| { shouldRun: false; reason: IdleCompactionGateSkipReason }
	| ({ shouldRun: true; methods: CompactionMethod[]; contextTokens: number; thresholdTokens: number } & (
			| { mode: "idle-timer"; delayMs: number }
			| { mode: "cold-resume"; coldReason: ColdReason }
	  ));

function idleTimeoutMs(seconds: number): number {
	return Math.max(IDLE_COMPACTION_MIN_SECONDS, Math.min(IDLE_COMPACTION_MAX_SECONDS, seconds)) * 1000;
}

/** Aim ahead of a live long-tier entry's next refresh; short or expired entries use the configured idle delay. */
export function computeIdleCompactionDelayMs(
	promptCacheEntry: PromptCacheEntry | undefined,
	timeoutSeconds: number,
	nowMs = Date.now(),
): number {
	if (promptCacheEntry?.tier === "long" && promptCacheEntry.touchedAt + promptCacheEntry.ttlMs > nowMs) {
		const refreshDelayMs = getCacheWarmingDelayMs(promptCacheEntry.ttlMs);
		if (refreshDelayMs !== undefined) {
			return Math.max(0, promptCacheEntry.touchedAt + refreshDelayMs - IDLE_COMPACTION_CACHE_LEAD_MS - nowMs);
		}
	}
	return idleTimeoutMs(timeoutSeconds);
}

function providerIdleDelaySeconds(model: Model | undefined): number | undefined {
	if (!model) return undefined;
	const seconds = resolveCatalogPolicy(model).idleCompactionDelay;
	return typeof seconds === "number" && isCatalogEndpointUrl(model, model.baseUrl) ? seconds : undefined;
}

/** Determine whether idle compaction should be armed now or run on this returning user turn. */
export function evaluateIdleCompactionGate(input: IdleCompactionGateInput): IdleCompactionGateDecision {
	const { model, settings, contextTokens, spotlightAvailable } = input;
	const thresholdTokens = settings.idleThresholdTokens;
	if (!settings.idleEnabled) return { shouldRun: false, reason: "disabled" };
	if (thresholdTokens <= 0) return { shouldRun: false, reason: "invalid-threshold" };
	const switched = input.mode === "cold-resume" && input.isUserTurn && input.modelSwitched === true;
	const trigger = switched && input.mode === "cold-resume" ? input.compactionTriggerTokens : undefined;
	if (model) {
		const overrides = settings.idleModelOverrides;
		const key = matchModelSelectorKey(overrides, model);
		const override = key === undefined ? undefined : overrides[key];
		if (override === false) return { shouldRun: false, reason: "disabled" };
		// Don't rewrite a reusable prefix based on an idle timeout. When a switch already
		// needs headroom, keep the cheap threshold pre-pass against the destination model.
		if (override !== true && trigger === undefined) {
			if (isPromptCachePersistent(model)) return { shouldRun: false, reason: "persistent-cache" };
			if (
				endpointTypes()[model.providerType ?? model.provider] === "engine" ||
				hasLocalLoopbackBaseUrl(model.baseUrl)
			) {
				return { shouldRun: false, reason: "local-endpoint" };
			}
		}
	}
	const runAtTokens = trigger === undefined ? thresholdTokens : Math.min(thresholdTokens, trigger);
	if (contextTokens < runAtTokens) return { shouldRun: false, reason: "below-threshold" };

	const plan = resolveIdleCompactionPlan(model, settings, { spotlightAvailable: spotlightAvailable?.() });
	const providerDelay = providerIdleDelaySeconds(model);
	const timeoutMs =
		settings.idleTimeoutSeconds === 0
			? (providerDelay ?? DEFAULT_IDLE_COMPACTION_SECONDS) * 1000
			: idleTimeoutMs(settings.idleTimeoutSeconds);
	if (input.mode === "idle-timer") {
		if (!plan.armsIdleTimer || plan.warmPrefixMethods.length === 0)
			return { shouldRun: false, reason: "no-eligible-methods" };
		// An assumed cache lifetime cannot schedule a warm-prefix pass ahead of the provider delay.
		const delayMs =
			providerDelay === undefined || model?.promptCache?.long !== undefined
				? computeIdleCompactionDelayMs(input.promptCacheEntry, timeoutMs / 1000, input.nowMs)
				: timeoutMs;
		return {
			shouldRun: true,
			mode: input.mode,
			methods: plan.warmPrefixMethods,
			delayMs,
			contextTokens,
			thresholdTokens: runAtTokens,
		};
	}

	if (!input.isUserTurn) return { shouldRun: false, reason: "not-user-turn" };
	if (plan.coldResumeMethods.length === 0) return { shouldRun: false, reason: "no-eligible-methods" };
	// Transcript inference knows the reply's provider/model, not its routed upstream. Only a
	// confirmed destination entry can veto a one-shot switch; ordinary resumes trust either.
	if (input.promptCacheStatus?.state === "warm" && (!switched || !input.promptCacheStatus.inferred))
		return { shouldRun: false, reason: "cache-warm" };
	const cache = input.promptCacheStatus;
	const kind = cache?.reason?.kind;
	let coldReason: ColdReason;
	if (switched) {
		coldReason = "model-switch";
	} else if (kind === "refresh-missed" || (kind === "expired" && providerDelay === undefined)) {
		coldReason = kind;
	} else {
		// The tracker may label an entry expired from its five-minute assumption, not a provider miss.
		const lastActivity =
			cache?.reason?.kind === "expired"
				? Math.max(cache.touchedAt, input.lastAssistantTimestamp ?? 0)
				: input.lastAssistantTimestamp;
		if (lastActivity === undefined || (input.nowMs ?? Date.now()) - lastActivity < timeoutMs)
			return { shouldRun: false, reason: "below-timeout" };
		coldReason = "idle-timeout";
	}
	return {
		shouldRun: true,
		mode: input.mode,
		methods: plan.coldResumeMethods,
		coldReason,
		contextTokens,
		thresholdTokens: runAtTokens,
	};
}
