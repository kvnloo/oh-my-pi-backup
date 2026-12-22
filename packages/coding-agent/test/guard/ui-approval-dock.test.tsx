/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * An escalated guard call in the approval prompt: the reviewer's reason under the title,
 * `Reviewer: <rationale>`, sanitized, wrapped over at most three rows until the prompt is
 * expanded, which a clipped reason always allows.
 */
import { describe, expect, test } from "bun:test";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { ApprovalDialog, type ApprovalDialogOptions } from "../../src/ui/overlays/panels/approval-dialog";
import { printRows } from "../../src/ui/print-rows";
import "../../src/ui/styles";
import { nativeShell } from "../helpers/native-shell";

const PROMPT = "Allow tool: bash\nCommand: terraform apply";
const RATIONALE =
	"The user asked to plan the change; applying it to the shared production stack was not clearly authorized.";
/** A reason no prompt width here fits in three rows. */
const LONG_RATIONALE = Array.from({ length: 5 }, () => RATIONALE).join(" ");
const noop = (): void => {};

function dialog(options: ApprovalDialogOptions = {}) {
	return <ApprovalDialog prompt={PROMPT} options={options} onApprove={noop} onDeny={noop} />;
}

function rows(options: ApprovalDialogOptions, width: number): string[] {
	return printRows(() => dialog(options), width).map(row => stripEscapes(row));
}

/** The reason as painted: the box's rows from `Reviewer:` up to the call's details, borders off. */
function reasonRows(painted: readonly string[]): string[] {
	const from = painted.findIndex(row => row.includes("Reviewer:"));
	const to = painted.findIndex(row => row.includes("Command:"));
	return painted.slice(from, to).map(row => row.slice(1, -1).trim());
}

describe("approval prompt of an escalated guard call", () => {
	test("shows the reviewer's whole reason, wrapped, when three rows hold it", () => {
		for (const width of [100, 60]) {
			const painted = rows({ reviewNote: `Reviewer: ${RATIONALE}` }, width);
			const reason = reasonRows(painted);
			expect(reason.join(" ")).toBe(`Reviewer: ${RATIONALE}`);
			expect(reason.length).toBeGreaterThan(1);
			for (const row of painted) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(width);
		}
		expect(reasonRows(rows({ reviewNote: "Reviewer: Review timed out." }, 60))).toEqual(["Reviewer: Review timed out."]);
	});

	test("clips a longer reason to three rows and offers the rest, with or without further details", () => {
		for (const width of [120, 60, 32]) {
			const painted = rows({ reviewNote: `Reviewer: ${LONG_RATIONALE}` }, width);
			const reason = reasonRows(painted);
			expect(reason).toHaveLength(3);
			expect(reason[2]).toEndWith("…");
			expect(`Reviewer: ${LONG_RATIONALE}`).toStartWith(reason.slice(0, 2).join(" "));
			expect(painted.at(-2)).toContain("details");
			for (const row of painted) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(width);
		}
		expect(rows({ reviewNote: `Reviewer: ${RATIONALE}` }, 120).at(-2)).not.toContain("details");
	});

	test("an ordinary prompt has no such row", () => {
		const plain = rows({}, 60);
		expect(plain.join("\n")).not.toContain("Reviewer:");
		const escalated = rows({ reviewNote: "Reviewer: Review timed out." }, 60);
		expect(escalated.filter(row => !row.includes("Reviewer:"))).toEqual(plain);
	});

	test("reviewer text cannot inject escapes or rows", () => {
		const painted = printRows(() => dialog({ reviewNote: "Reviewer: first\nsecond\x1b[2J\x07 third" }), 80).join("\n");
		expect(stripEscapes(painted)).toContain("Reviewer: first second third");
		expect(painted).not.toContain("\x1b[2J");
		expect(painted).not.toContain("\x07");
	});

	test("the native prompt expands a clipped reason even for a complete shell command", async () => {
		const ui = await nativeShell();
		await using _ = ui;
		// The session frame mounts the prompt in the dock's `approval` slot; a bare shell draws its `ask` slot.
		// No full prompt: the reason alone must make the prompt expandable.
		const reviewNote = `Reviewer: ${LONG_RATIONALE}`;
		ui.shell.dock.slot("ask").set(() => dialog({ shellCommand: "terraform apply", reviewNote }));
		const line = () => ui.node("text", "reviewNote").p;
		expect(line()).toMatchObject({ text: reviewNote, wrap: "word", lines: 3 });
		ui.click("button", "expand");
		expect(line()).toMatchObject({ wrap: "word" });
		expect(line().lines).toBeUndefined();
		ui.click("button", "expand");
		expect(line().lines).toBe(3);
	});
});
