import { describe, expect, it, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { GuardModel } from "@oh-my-pi/pi-coding-agent/guard/reviewer";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval";
import { invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval";
import { obfuscateToolArguments } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ApprovalBroker } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { answer, guard, denial, scriptedModel } from "./harness";

const ran: AgentToolResult<unknown> = { content: [{ type: "text", text: "ran" }] };

/** A headless prelude call with `model` as the session's reviewer. */
function call(
	model: GuardModel,
	{
		name = "probe",
		approval = "exec",
		parameters = { ref: "main" },
		obfuscator,
	}: {
		name?: string;
		approval?: EvalPreludeDefinition["approval"];
		parameters?: unknown;
		obfuscator?: SecretObfuscator;
	} = {},
) {
	const invoke = vi.fn(async () => ran);
	const definition: EvalPreludeDefinition = {
		name,
		documentation: "Probe documentation",
		javascript: "",
		python: "",
		exports: [name],
		approval,
		invoke,
	};
	const reviewer = guard(model).controller;
	const journal = SessionManager.inMemory();
	const broker = new ApprovalBroker({
		hasHandlers: () => false,
		emit: async () => {},
		records: () => journal,
		reviewer: () => reviewer,
	});
	const session: ToolSession = {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getEvalPreludes: () => [definition],
	};
	const context = {
		settings: Settings.isolated({ "tools.approvalMode": "guard" }),
		hasUI: false,
		approvalBroker: broker,
		toolSecrets: obfuscator && {
			sanitizeArguments: (args: Record<string, unknown>) => obfuscateToolArguments(obfuscator, args),
			sanitizeText: (text: string) => obfuscator.obfuscate(text),
		},
	} as unknown as AgentToolContext;
	return { result: invokeEvalPrelude(name, parameters, { session, toolCallId: "call", context }), invoke };
}

describe("eval prelude host calls under guard mode", () => {
	it("reviews a read prelude even when it shares a built-in name, masking only the review", async () => {
		const marker = "synthetic-prelude-value";
		const obfuscator = new SecretObfuscator([], "prelude-test");
		const token = obfuscator.registerNamedSecret("input", marker);
		const model = scriptedModel(answer());
		const { result, invoke } = call(model, { name: "read", approval: "read", parameters: marker, obfuscator });

		expect(await result).toEqual(ran);
		expect(invoke).toHaveBeenCalledWith(marker, expect.anything());
		expect(model.requests).toHaveLength(1);
		expect(model.requests[0].context).toContain(token);
		expect(JSON.stringify(model.requests)).not.toContain(marker);
	});

	it("runs a call the reviewer allows where nobody can be asked", async () => {
		const model = scriptedModel(answer());
		const { result, invoke } = call(model);

		expect(await result).toEqual(ran);
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(model.requests).toHaveLength(1);
	});

	it.each([
		["denies", denial()],
		["escalates after an invalid reply", "invalid verdict"],
	])("never runs a call the reviewer %s where nobody can be asked", async (_name, reply) => {
		const { result, invoke } = call(scriptedModel(reply));

		await expect(result).rejects.toThrow();
		expect(invoke).not.toHaveBeenCalled();
	});
});
