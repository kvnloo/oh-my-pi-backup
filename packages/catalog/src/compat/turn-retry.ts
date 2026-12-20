import type { CatalogPolicyInputs } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

export interface TurnRetryPolicy {
	/** Same-model turn retries after a transient failure, before fallback. */
	maxRetries?: number;
	/** Transport attempts owned by the turn-level retry saga. */
	maxHttpAttempts?: number;
}

/** Resolved deployment contract for a transient failure owned by turn recovery. */
export function resolveTurnRetryPolicy(model: CatalogPolicyInputs): TurnRetryPolicy {
	const configured = resolveCatalogPolicy(model).turnRetryPolicy;
	if (typeof configured !== "object" || configured === null || Array.isArray(configured)) return {};
	const policy = configured as Record<string, unknown>;
	const maxRetries = policy.maxRetries;
	const maxHttpAttempts = policy.maxHttpAttempts;
	return {
		maxRetries:
			typeof maxRetries === "number" && Number.isInteger(maxRetries) && maxRetries > 0 ? maxRetries : undefined,
		maxHttpAttempts:
			typeof maxHttpAttempts === "number" && Number.isInteger(maxHttpAttempts) && maxHttpAttempts > 0
				? maxHttpAttempts
				: undefined,
	};
}
