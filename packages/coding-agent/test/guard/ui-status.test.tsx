/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The status line's `Guard` badge: shown while the approval mode is `guard`, beside the work mode's
 * badge, counting the reviews in flight and warning when no reviewer model can run.
 */
import { describe, expect, test } from "bun:test";
import { createRoot, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { StatusLineSettings } from "../../src/modes/view-model/status-line/types";
import { StatusBarPreview } from "../../src/ui/status/composer-facts";
import type { StatusFacts } from "../../src/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "../../src/ui/status/segments";
import { createStatusLine } from "../../src/ui/status/status-line";
import "../../src/ui/styles/status";
import { nativeShell } from "../helpers/native-shell";
import { corpusStatusFacts } from "../ui/status/fixture";

const SETTINGS: StatusLineSettings = {
	preset: "custom",
	leftSegments: ["mode"],
	rightSegments: [],
	sessionAccent: false,
};

function facts(extra: Partial<StatusFacts>): StatusFacts {
	return { ...corpusStatusFacts(), ...extra };
}

/** The bar's rows as the terminal paints `state`, at `width` cells. */
function barRows(state: StatusFacts, width = 80): string[] {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	return createRoot(dispose => {
		try {
			const { preview } = createStatusLine({
				settings: () => SETTINGS,
				facts: () => state,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			return paintNode(env, preview(undefined), width).rows.map(row => Bun.stripANSI(row).trim());
		} finally {
			dispose();
		}
	});
}

function modeView(state: StatusFacts) {
	return segmentView("mode", state, effectiveStatusSettings(SETTINGS));
}

describe("status line guard badge", () => {
	test("is absent unless the approval mode is guard", () => {
		expect(modeView(facts({}))).toBeNull();
		expect(barRows(facts({}))).toEqual([]);
	});

	test("shows an accent Guard badge in guard mode", () => {
		const view = modeView(facts({ guard: { pending: 0 } }));
		expect(view?.spans).toEqual([{ t: "Guard", s: "accent" }]);
		expect(view?.tone).toBeUndefined();
		expect(barRows(facts({ guard: { pending: 0 } }))).toEqual(["Guard"]);
	});

	test("coexists with the plan badge", () => {
		const state = facts({ plan: true, guard: { pending: 0 } });
		expect(
			modeView(state)
				?.spans.map(span => span.t)
				.join(""),
		).toBe("Plan · Guard");
		expect(barRows(state)).toEqual(["Plan · Guard"]);
		// The plan badge alone is unchanged.
		expect(barRows(facts({ plan: true }))).toEqual(["Plan"]);
	});

	test("counts the reviews in flight", () => {
		const state = facts({ guard: { pending: 2 } });
		expect(modeView(state)?.spans).toEqual([
			{ t: "Guard", s: "accent" },
			{ t: " reviewing 2", s: "dim" },
		]);
		expect(barRows(state)).toEqual(["Guard reviewing 2"]);
	});

	test("turns to the warning tone when no reviewer model can run", () => {
		const state = facts({ guard: { pending: 0, unavailable: "no model for role guard\nor judge" } });
		const view = modeView(state);
		expect(view?.tone).toBe("warning");
		expect(view?.spans.every(span => span.s === "warning")).toBe(true);
		expect(view?.title).toBe("Guard has no reviewer model: no model for role guard or judge");
		expect(barRows(state)).toEqual(["[!] Guard no reviewer"]);
	});

	test("never overflows a narrow bar: the badge shows whole or gives way", () => {
		const state = facts({ plan: true, guard: { pending: 12 } });
		const whole = "Plan · Guard reviewing 12";
		expect(barRows(state, 40)).toEqual([whole]);
		expect(barRows(state, 10)).toEqual([]);
		for (const width of [4, 16, 22, 26, 30]) {
			const rows = barRows(state, width);
			expect(rows.length === 0 || (rows.length === 1 && rows[0] === whole)).toBe(true);
		}
	});

	test("updates the mode segment through the native backend", async () => {
		const state = signal(facts({ guard: { pending: 1 } }));
		const ui = await nativeShell();
		await using _ = ui;
		ui.shell.transcript.append(() => <StatusBarPreview settings={() => SETTINGS} facts={state} />);
		expect(ui.node("seg", "mode").p).toMatchObject({
			spans: [
				{ t: "Guard", s: "accent" },
				{ t: " reviewing 1", s: "dim" },
			],
			title: "Guard: a second model approves or blocks risky actions",
		});
		state.set(facts({ guard: { pending: 0, unavailable: "no credentials" } }));
		expect(ui.node("seg", "mode").p).toMatchObject({ tone: "warning", icon: "warning" });
	});
});
