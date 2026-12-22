/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Guard on tool cards: the review under way, the reviewer's allow mark (its rationale when
 * expanded), and the "Blocked by guard" card of a denied call. Each state is checked as the
 * terminal paints it and through the native backend. Rebuilt cards show the recorded decision and reason.
 */
import { describe, expect, test } from "bun:test";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { GuardVerdict } from "../../src/guard/types";
import { EventController } from "../../src/modes/controllers/event-controller";
import { printRows } from "../../src/ui/print-rows";
import "../../src/ui/styles/tools";
import "../../src/ui/tools";
import { guardVerdicts } from "../../src/ui/transcript/guard";
import { ToolBlock, ToolCall, type ToolCallResult } from "../../src/ui/transcript/tool-block";
import { nativeShell } from "../helpers/native-shell";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { feed } from "../helpers/tcodingagen17";

const NOW = 1_700_000_000_000;
const PUSH = { command: "git push --force origin main" };
const ALLOW: GuardVerdict = {
	outcome: "allow",
	source: "model",
	rationale: "Running the project's own test suite is routine local development.",
	risk: "low",
	authorization: "high",
	model: "anthropic/claude-haiku",
	durationMs: 840,
};
const DENY: GuardVerdict = {
	outcome: "deny",
	source: "model",
	rationale: "The user asked for a commit, not a force push to the shared main branch.",
	risk: "high",
	authorization: "unknown",
	model: "anthropic/claude-haiku",
	durationMs: 1900,
};
const DENIED_RESULT: ToolCallResult = {
	content: [
		{
			type: "text",
			text: `Blocked by reviewer: ${DENY.rationale}\nYou must not attempt to achieve the same outcome via workaround.`,
		},
	],
	isError: true,
};
const OK_RESULT: ToolCallResult = { content: [{ type: "text", text: "12 pass\n0 fail" }], details: { exitCode: 0 } };

function bashCall(id: string, args: Record<string, unknown> = PUSH): ToolCall {
	return new ToolCall({ id, name: "bash", label: "Bash", args, now: () => NOW });
}

/** The call's card as the terminal paints it at `width`, escapes stripped. */
function rows(call: ToolCall, width = 80): string[] {
	return printRows(() => <ToolBlock call={call} />, width, { now: NOW }).map(row => stripEscapes(row));
}

/** A call the live event stream drove: started, reviewed, then settled with `result`. */
function liveCall(id: string, verdict: GuardVerdict, result: ToolCallResult, args = PUSH): ToolCall {
	const call = bashCall(id, args);
	call.setExecutionStarted(NOW - 2000);
	call.setGuardState("reviewing");
	call.setGuardState(verdict);
	call.updateResult(result, false, NOW);
	return call;
}

/** The same call as a resumed session rebuilds it from its entries. */
function rebuiltCall(id: string, verdict: GuardVerdict, result: ToolCallResult, args = PUSH): ToolCall {
	const recorded = guardVerdicts([
		{
			type: "custom",
			customType: "tool_approval_resolved",
			data: {
				toolCallId: id,
				toolName: "bash",
				approved: verdict.outcome === "allow",
				by: "reviewer",
				review: { decision: verdict.outcome, reason: verdict.rationale, via: "model" },
				resolvedAt: new Date(NOW).toISOString(),
			},
		},
	]);
	const call = bashCall(id, args);
	call.setGuardState(recorded.get(id));
	call.setArgsComplete();
	call.setExecutionStarted(NOW - 2000);
	call.updateResult(result, false, NOW);
	return call;
}

describe("guard tool cards", () => {
	test("a call under review says so under its card", async () => {
		const call = bashCall("reviewing");
		call.setExecutionStarted(NOW);
		const before = rows(call);
		call.setGuardState("reviewing");
		const painted = rows(call);
		// The mark is one row added under the card; the card itself is untouched.
		expect(painted.filter(row => row.includes("guard: reviewing"))).toHaveLength(1);
		expect(painted.filter(row => !row.includes("guard: reviewing"))).toEqual(before);

		const ui = await nativeShell();
		await using _ = ui;
		ui.shell.transcript.append(() => <ToolBlock call={call} />);
		expect(ui.node("tool").p).toMatchObject({
			status: "running",
			badges: [{ text: "guard: reviewing", tone: "accent" }],
		});
	});

	test("denying one of two pending reviews leaves the other card reviewing", async () => {
		const ctx = createInteractiveModeContext({ session: { sessionId: "session" } });
		const controller = new EventController(ctx);
		const pending = (id: string, args: Record<string, unknown>) => {
			const card = ctx.presentToolCall({ id, args, name: "bash", tool: undefined, cwd: process.cwd() });
			ctx.pendingTools.set(id, card);
			card.call!.setExecutionStarted(NOW);
			return card.call!;
		};
		try {
			const denied = pending("publish", PUSH);
			const reviewing = pending("test", { command: "bun test" });
			const review = { type: "guard_review", toolName: "bash" };
			await feed(
				controller,
				{ ...review, phase: "start", toolCallId: "publish" },
				{ ...review, phase: "start", toolCallId: "test" },
				{ ...review, phase: "end", toolCallId: "publish", verdict: DENY },
			);
			denied.updateResult(DENIED_RESULT, false, NOW);

			expect(rows(denied).join("\n")).toContain(DENY.rationale);
			expect(rows(reviewing).join("\n")).toContain("bun test");
			expect(rows(reviewing).join("\n")).toContain("guard: reviewing");
			expect(rows(reviewing).join("\n")).not.toContain(DENY.rationale);
		} finally {
			controller.dispose();
		}
	});

	test("a reviewer allow leaves a compact mark, with the rationale when expanded", async () => {
		const call = liveCall("allowed", ALLOW, OK_RESULT, { command: "bun test" });
		const mark = `  guard ${currentTheme().symbols.symbol("status.success")}`;
		const collapsed = rows(call);
		expect(collapsed.filter(row => row.trimEnd() === mark)).toHaveLength(1);
		expect(collapsed.join("\n")).not.toContain("routine local development");

		call.setExpanded(true);
		expect(rows(call).join("\n")).toContain(`${mark} ${ALLOW.rationale}`);
		// Narrow, the rationale wraps under its own first word, each row using the width left of the mark.
		const narrow = rows(call, 44).filter(row => row.startsWith("  guard ") || row.startsWith(" ".repeat(10)));
		expect(narrow.length).toBeGreaterThan(1);
		expect(narrow.map(row => row.slice(10).trim()).join(" ")).toBe(ALLOW.rationale);
		for (const row of narrow.slice(1)) expect(row).toMatch(/^ {10}\S/);

		const ui = await nativeShell();
		await using _ = ui;
		ui.shell.transcript.append(() => <ToolBlock call={call} />);
		expect(ui.node("tool").p).toMatchObject({
			status: "done",
			title: "Bash",
			badges: [{ text: "guard ✓", tone: "muted", title: ALLOW.rationale }],
		});
	});

	test("a reviewer deny draws the blocked card, unlike an ordinary tool error", async () => {
		const call = liveCall("denied", DENY, DENIED_RESULT);
		const painted = rows(call).join("\n");
		expect(painted).toContain("Blocked by guard");
		expect(painted).toContain("git push --force origin main");
		expect(painted.split(DENY.rationale)).toHaveLength(2);
		// The agent-facing guidance in the tool error is not the card's content.
		expect(painted).not.toContain("You must not attempt");

		const ordinary = bashCall("failed");
		ordinary.setExecutionStarted(NOW - 2000);
		ordinary.updateResult({ content: [{ type: "text", text: "fatal: no upstream" }], isError: true }, false, NOW);
		expect(rows(ordinary).join("\n")).not.toContain("Blocked by guard");

		const ui = await nativeShell();
		await using _ = ui;
		ui.shell.transcript.append(() => <ToolBlock call={call} />);
		const tool = ui.node("tool");
		expect(tool.p).toMatchObject({
			name: "bash",
			title: "Blocked by guard",
			target: "Bash: git push --force origin main",
			status: "error",
			tone: "warning",
		});
		expect(tool.p.badges).toBeUndefined();
		// The collapsed card shows the reason alone.
		const collapsed = JSON.stringify(ui.tree(tool.id));
		expect(collapsed).toContain(DENY.rationale);
		expect(collapsed).not.toContain("risk high");
		expect(collapsed).not.toContain("You must not attempt");
		call.setExpanded(true);
		expect(JSON.stringify(ui.tree(ui.node("tool").id))).toContain("risk high · authorization unknown");
	});

	test("the expanded blocked card adds how the verdict was reached", () => {
		const call = liveCall("denied", DENY, DENIED_RESULT);
		expect(rows(call).join("\n")).not.toContain("risk high");
		call.setExpanded(true);
		expect(rows(call).join("\n")).toContain("risk high · authorization unknown · anthropic/claude-haiku · 1.9s");
	});

	test.each([
		["allow", ALLOW, OK_RESULT],
		["deny", DENY, DENIED_RESULT],
	] as const)("a rebuilt %s card shows the decision and reason recorded by the broker", (_name, verdict, result) => {
		const live = liveCall("call", verdict, result);
		const rebuilt = rebuiltCall("call", verdict, result);
		for (const width of [100, 48]) expect(rows(rebuilt, width)).toEqual(rows(live, width));
		rebuilt.setExpanded(true);
		const painted = rows(rebuilt, 120).join("\n");
		expect(painted.split(verdict.rationale)).toHaveLength(2);
		expect(painted).not.toContain("anthropic/claude-haiku");
	});

	test("a call aborted under review stops saying it is being reviewed", () => {
		const call = bashCall("aborted");
		call.setExecutionStarted(NOW);
		call.setGuardState("reviewing");
		call.seal();
		expect(rows(call).join("\n")).not.toContain("guard: reviewing");
	});

	test("hidden tool activity still shows a blocked call, and nothing of an allowed one", () => {
		const allowed = liveCall("quiet", ALLOW, OK_RESULT);
		allowed.setActivityVisible(false);
		expect(rows(allowed)).toEqual([]);
		const denied = liveCall("loud", DENY, DENIED_RESULT);
		denied.setActivityVisible(false);
		expect(rows(denied).join("\n")).toContain("Blocked by guard");
	});

	test("an escalated call keeps its ordinary card", () => {
		const call = bashCall("asked");
		call.setExecutionStarted(NOW);
		const plain = rows(call);
		call.setGuardState("reviewing");
		call.setGuardState(undefined);
		expect(rows(call)).toEqual(plain);
	});

	test("reviewer text cannot inject escapes or rows, and the cards fit narrow widths", () => {
		const hostile: GuardVerdict = { ...DENY, rationale: "bad\x1b[31m idea\nsecond line\x07" };
		const denied = liveCall("hostile", hostile, DENIED_RESULT);
		const text = printRows(() => <ToolBlock call={denied} />, 80, { now: NOW }).join("\n");
		expect(stripEscapes(text)).toContain("bad idea second line");
		expect(text).not.toContain("\x07");
		expect(text).not.toContain("\x1b[31m idea");

		const allowed = liveCall("narrow", { ...ALLOW, rationale: hostile.rationale }, OK_RESULT);
		allowed.setExpanded(true);
		for (const call of [denied, allowed])
			for (const width of [24, 40])
				for (const row of rows(call, width)) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(width);
	});

	test("only verdicts guard itself answered mark rebuilt cards", () => {
		const entry = (data: Record<string, unknown>) => ({ type: "custom", customType: "tool_approval_resolved", data });
		const review = { decision: "allow", reason: ALLOW.rationale, via: "model" };
		const verdicts = guardVerdicts([
			entry({ toolCallId: "a", approved: true, by: "reviewer", review }),
			entry({ toolCallId: "b", approved: true, by: "local", review: { ...review, decision: "ask" } }),
			entry({ toolCallId: "c", approved: true, by: "extension" }),
			entry({ toolCallId: "d", approved: false, by: "reviewer", review: { decision: "deny" } }),
			{ type: "custom", customType: "job_result", data: { toolCallId: "e", by: "reviewer", review } },
			entry({ toolCallId: "f", approved: false, by: "reviewer", review }),
			entry({ toolCallId: "g", approved: true, by: "reviewer", review: { ...review, via: "allow-once" } }),
		]);
		expect([...verdicts.keys()]).toEqual(["a", "g"]);
		expect(verdicts.get("a")).toEqual({ outcome: "allow", rationale: ALLOW.rationale });
	});
});
