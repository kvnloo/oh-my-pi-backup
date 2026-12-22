import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { GuardAction, GuardTranscriptEntry } from "@oh-my-pi/pi-coding-agent/guard/context";
import { GuardController, type GuardHost } from "@oh-my-pi/pi-coding-agent/guard/controller";
import type { GuardAssessment, GuardCompletionRequest, GuardModel } from "@oh-my-pi/pi-coding-agent/guard/reviewer";
import type { GuardReviewEvent, GuardModelStatus } from "@oh-my-pi/pi-coding-agent/guard/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFormDialogResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";

type Reply = (request: GuardCompletionRequest, signal: AbortSignal) => string | Promise<string>;

export interface ScriptedModel extends GuardModel {
	/** Every completion the reviewer asked for, in order. */
	readonly requests: GuardCompletionRequest[];
}

/** A reviewer model that answers each completion with `reply`; pass an `unavailable` status for no model. */
export function scriptedModel(
	reply: string | Reply,
	status: GuardModelStatus = { kind: "ok", model: "test/reviewer" },
): ScriptedModel {
	const requests: GuardCompletionRequest[] = [];
	return {
		requests,
		status: () => status,
		async complete(request, signal) {
			requests.push(request);
			return { text: typeof reply === "string" ? reply : await reply(request, signal), model: "test/reviewer" };
		},
	};
}

/** The reviewer's assessment of a routine call, with selected fields overridden. */
export function answer(fields: Partial<GuardAssessment> = {}) {
	return JSON.stringify({
		effect: "Builds the project.",
		injection: false,
		risk_level: "low",
		user_authorization: "low",
		rationale: "Routine.",
		...fields,
	} satisfies GuardAssessment);
}

/** The reviewer's assessment of a call it stops. A model that always gives it is asked twice per call. */
export function denial(rationale = "No."): string {
	return answer({ risk_level: "high", user_authorization: "unknown", rationale });
}

/** The conversation a reviewer was shown, one entry for each line between the markers. */
export function transcript(context: string): GuardTranscriptEntry[] {
	const lines = context.split("\n");
	return lines
		.slice(lines.indexOf(">>> TRANSCRIPT START") + 1, lines.indexOf(">>> TRANSCRIPT END"))
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line));
}

export function userSays(session: SessionManager, text: string): void {
	session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

export function submitForm(
	sessionManager: SessionManager | undefined,
	id: string,
	html: string,
	submission: ExtensionFormDialogResult,
	obfuscate?: (text: string) => string,
) {
	const ask = new AskTool({
		cwd: "/work",
		hasUI: true,
		sessionManager,
		settings: Settings.isolated({ "tools.approvalMode": "guard", "ask.notify": "off" }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		obfuscate,
	});
	return ask.execute(id, { html }, undefined, undefined, {
		hasUI: true,
		ui: { formDialog: async () => submission },
	} as unknown as AgentToolContext);
}

/** A pending bash call as the approval gate hands it to the reviewer; `command` fills the arguments and the prompt. */
export function action(overrides: Partial<GuardAction> & { command?: string } = {}): GuardAction {
	const { command = "make deploy", ...rest } = overrides;
	return {
		toolCallId: "call-1",
		toolName: "bash",
		tier: "exec",
		cwd: "/work",
		args: { command },
		details: `Allow tool: bash\nCommand: ${command}`,
		targets: [],
		...rest,
	};
}

export interface TestGuardReview {
	controller: GuardController;
	settings: Settings;
	/** The session the controller's host currently reports; assign another to switch sessions. */
	session: SessionManager;
	events: GuardReviewEvent[];
	/** Notes the controller queued for the agent. */
	told: string[];
}

/** A controller over an in-memory session in guard mode. */
export function guard(
	model: GuardModel,
	options: { settings?: Record<string, unknown>; host?: Partial<GuardHost> } = {},
): TestGuardReview {
	const settings = Settings.isolated({ "tools.approvalMode": "guard", ...options.settings });
	const state: TestGuardReview = {
		controller: undefined as never,
		settings,
		session: SessionManager.inMemory("/work"),
		events: [],
		told: [],
	};
	state.controller = new GuardController({
		settings,
		sessionId: () => state.session.getHeader(),
		approvalMode: () => "guard",
		entries: () => state.session.getBranchView(),
		writes: name => ["write", "edit", "ast_edit"].includes(name),
		instructionFiles: () => [],
		subagent: () => false,
		delegation: () => undefined,
		redact: text => text,
		model,
		emit: event => void state.events.push(event),
		tellAgent: text => void state.told.push(text),
		...options.host,
	});
	return state;
}
