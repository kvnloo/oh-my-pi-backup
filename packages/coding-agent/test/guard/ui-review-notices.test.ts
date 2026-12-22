/**
 * What the TUI tells the user as guard reviews end: how to allow a blocked call, once per
 * session, and that the denial limit took over, once each time it does. Driven through the event
 * controller with the session's `guard_review` events.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { GuardVerdict } from "../../src/guard/types";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { EventController } from "../../src/modes/controllers/event-controller";
import { InputController } from "../../src/modes/controllers/input-controller";
import type { ApprovalMode } from "../../src/tools/approval";
import { initTheme } from "../../src/ui/theme/service";
import { attachTerminal, createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { feed } from "../helpers/tcodingagen17";

const DENY: GuardVerdict = {
	outcome: "deny",
	source: "model",
	rationale: "Not requested.",
	risk: "high",
	authorization: "unknown",
	durationMs: 900,
};
const ALLOW: GuardVerdict = { outcome: "allow", source: "model", rationale: "Routine action.", durationMs: 300 };
const CACHED_ALLOW: GuardVerdict = { ...ALLOW, source: "cache", durationMs: 0 };
const LIMIT: GuardVerdict = {
	outcome: "ask",
	source: "breaker",
	rationale: "Guard denial limit reached.",
	durationMs: 0,
};

describe("guard notices", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		initTheme();
	});
	afterEach(() => resetSettingsForTest());

	test("Option+Shift+A changes the session mode once without editing the draft", () => {
		let mode: ApprovalMode = "write";
		const ctx = createInteractiveModeContext({
			session: {
				get approvalMode() {
					return mode;
				},
				approvalModePinned: false,
				setApprovalMode(next) {
					mode = next;
					return true;
				},
			},
		});
		const term = attachTerminal(ctx);
		try {
			ctx.composer.setText("keep my draft");
			new InputController(ctx).setupKeyHandlers();
			term.press("alt+shift+a");
			term.press("alt+shift+a", { kind: "release" });
			expect(ctx.session.approvalMode).toBe("guard");
			expect(ctx.composer.text()).toBe("keep my draft");
			expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("guard"), { key: "approval-mode" });
		} finally {
			term.dispose();
		}
	});

	function setup() {
		const current = { sessionId: "first" };
		const ctx = createInteractiveModeContext({
			session: {
				get sessionId() {
					return current.sessionId;
				},
			},
		});
		const controller = new EventController(ctx);
		let calls = 0;
		const reviewed = (verdict: GuardVerdict) =>
			feed(controller, {
				type: "guard_review",
				phase: "end",
				toolCallId: `call-${calls++}`,
				toolName: "bash",
				verdict,
			});
		return { ctx, current, reviewed };
	}

	test("the first blocked call of each session says how to allow it", async () => {
		const { ctx, current, reviewed } = setup();
		await reviewed(ALLOW);
		expect(ctx.showStatus).toHaveBeenCalledTimes(0);
		await reviewed(DENY);
		await reviewed(DENY);
		expect(ctx.showStatus).toHaveBeenCalledTimes(1);

		// `/new` or a resumed session: its first blocked call gets the hint again.
		current.sessionId = "second";
		await reviewed(DENY);
		await reviewed(DENY);
		expect(ctx.showStatus).toHaveBeenCalledTimes(2);
	});

	test("the denial limit is announced once while it holds, and again when it takes over anew", async () => {
		const { ctx, reviewed } = setup();
		await reviewed(DENY);
		expect(ctx.showWarning).toHaveBeenCalledTimes(0);
		await reviewed(LIMIT);
		await reviewed(LIMIT);
		// A cached answer says nothing about the limit, which is checked before the reviewer model runs.
		await reviewed(CACHED_ALLOW);
		await reviewed({ ...LIMIT, source: "failure", rationale: "Review cancelled." });
		await reviewed(LIMIT);
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);

		await reviewed(ALLOW);
		await reviewed(LIMIT);
		expect(ctx.showWarning).toHaveBeenCalledTimes(2);
	});
});
