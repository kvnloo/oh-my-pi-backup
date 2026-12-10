export type PlanModeStyle = "spec" | "design";

export interface PlanModeState {
	enabled: boolean;
	planFilePath: string;
	workflow?: "parallel" | "iterative";
	style?: PlanModeStyle;
	reentry?: boolean;
}

export function planModeLabel(style?: PlanModeStyle): "Design" | "Plan" {
	return style === "design" ? "Design" : "Plan";
}

export function filterStalePlanModeContextMessages<T extends { role: string; customType?: string; details?: unknown }>(
	messages: T[],
	state: PlanModeState | undefined,
): T[] {
	if (!state?.enabled) return messages;
	const activeStyle = state.style ?? "spec";
	const isStale = (message: T) =>
		message.role === "custom" &&
		message.customType === "plan-mode-context" &&
		((message.details as { style?: string } | undefined)?.style ?? "spec") !== activeStyle;
	return messages.some(isStale) ? messages.filter(message => !isStale(message)) : messages;
}
