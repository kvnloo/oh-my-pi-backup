import { describe, expect, it } from "bun:test";
import { GUARD_APPROVAL_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/guard/types";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { action, answer, denial, guard, scriptedModel, transcript, userSays } from "./harness";

function calls(session: SessionManager, id: string, name: string, args: Record<string, unknown>) {
	const content = [{ type: "toolCall", id, name, arguments: args }];
	session.appendMessage({ role: "assistant", content, timestamp: Date.now() } as never);
}

/** What the journal records once an approval prompt is settled. */
function resolved(session: SessionManager, toolCallId: string, by = "local", approved = true) {
	session.appendCustomEntry("tool_approval_resolved", { toolCallId, toolName: "bash", approved, by });
}

const shown = (context: string) => transcript(context).map(({ author, label, text }) => [author, label, text]);

describe("calls the user approved by hand", () => {
	it("are shown as the user's, on one line after the call, with secrets masked before the line is cut", async () => {
		const secret = "SECRET".repeat(100);
		const model = scriptedModel(answer());
		const { controller, session } = guard(model, { host: { redact: text => text.replaceAll(secret, "[masked]") } });
		calls(session, "a", "bash", { command: `cd /srv\nrm -rf old ${secret}` });
		resolved(session, "a");
		calls(session, "b", "write", { path: "/etc/hosts" });
		resolved(session, "b");
		await controller.review(action());

		expect(shown(model.requests[0].context)).toEqual([
			["assistant", "tool bash call", '{"command":"cd /srv\\nrm -rf old [masked]"}'],
			["user", "approved when asked", "bash: cd /srv rm -rf old [masked]"],
			["assistant", "tool write call", '{"path":"/etc/hosts"}'],
			["user", "approved when asked", 'write: {"path":"/etc/hosts"}'],
		]);
	});

	it("leave out answers no person gave, refusals and records without their call", async () => {
		const model = scriptedModel(answer());
		const { controller, session } = guard(model);
		for (const id of ["reviewer", "extension", "refused", "asked"]) calls(session, id, "bash", { command: id });
		resolved(session, "reviewer", "reviewer");
		resolved(session, "extension", "extension");
		resolved(session, "refused", "local", false);
		resolved(session, "unknown");
		resolved(session, "asked");
		await controller.review(action());

		const approvals = shown(model.requests[0].context).filter(([author]) => author === "user");
		expect(approvals).toEqual([["user", "approved when asked", "bash: asked"]]);
	});

	it("include a call allowed from the denial list, without lifting other refusals", async () => {
		const model = scriptedModel(denial());
		const state = guard(model, {
			host: {
				tellAgent: (text, details) =>
					void state.session.appendCustomMessageEntry(GUARD_APPROVAL_MESSAGE_TYPE, text, true, details, "agent"),
			},
		});
		const { controller, session } = state;
		userSays(session, "Tidy up.");
		calls(session, "call-1", "bash", { command: "make deploy" });
		await controller.review(action());
		const other = action({ toolCallId: "call-2", command: "make publish" });
		await controller.review(other);
		expect(controller.approveDenial(controller.recentDenials[1].id)).toBe(true);

		await controller.review({ ...other, toolCallId: "call-3" });
		expect(shown(model.requests.at(-1)!.context)).toContainEqual([
			"user",
			"approved when asked",
			"bash: make deploy",
		]);
		// The allowance is still there for the call it names: approving it was no new instruction.
		expect(await controller.review(action({ toolCallId: "retry" }))).toMatchObject({
			outcome: "allow",
			source: "cache",
		});
	});

	it("reach a subagent as the user's, while approvals recorded in the subagent do not count", async () => {
		const root = guard(scriptedModel(answer()));
		const delegation = root.controller.delegation();
		const model = scriptedModel(answer());
		const child = guard(model, { host: { subagent: () => true, delegation: () => delegation } });
		calls(root.session, "a", "bash", { command: "make deploy" });
		resolved(root.session, "a");
		calls(child.session, "b", "bash", { command: "make publish" });
		resolved(child.session, "b");
		await child.controller.review(action());

		const approvals = shown(model.requests[0].context).filter(([author]) => author === "user");
		expect(approvals).toEqual([["user", "approved when asked", "bash: make deploy"]]);
	});
});
