/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Where the user allowed a call guard had blocked (`/guard denials`), the session keeps an
 * `guard-approval` message: a note for the agent, with the allowed call in its details. The
 * transcript, live and rebuilt, shows it as one line naming the call, and `/tree` as a row of the
 * same; neither shows the note's text or the message's type name.
 */
import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { GUARD_APPROVAL_MESSAGE_TYPE, type GuardApprovalDetails } from "../../src/guard/types";
import { type MessageFaceEnv, messageFace } from "../../src/modes/interactive/messages";
import { entrySearchText } from "../../src/modes/view-model/overlays/tree-entry-labels";
import { printRows } from "../../src/ui/print-rows";
import "../../src/ui/styles";
import { nativeShell } from "../helpers/native-shell";
import { renderTreeSelector } from "../helpers/tree-selector";
import { treeNode } from "../helpers/ucodingagen12";

const NOTE =
	"The user approved a call that guard mode blocked. Repeat that exact call once; it will be allowed.";
const DETAILS: GuardApprovalDetails = {
	summary: "bash: git push --force origin main",
	toolName: "bash",
	toolCallId: "call-1",
};
const HIDDEN = [NOTE, "Repeat that exact call", GUARD_APPROVAL_MESSAGE_TYPE];

const ENV: MessageFaceEnv = {
	expanded: () => false,
	activityVisible: () => true,
	advisorCollapsedLines: () => 0,
	renderer: () => undefined,
	onRenderError: () => {},
	imageLinks: () => undefined,
	skillPath: () => undefined,
	actions: () => false,
	hour12: () => undefined,
	promptZones: () => false,
	magicKeywords: () => [],
	audioFile: () => undefined,
	onUserAction: () => {},
};

/** The transcript face of the approval message as the session stores it, with or without details. */
function approvalFace(details: GuardApprovalDetails | undefined) {
	const message = {
		role: "custom",
		customType: GUARD_APPROVAL_MESSAGE_TYPE,
		content: NOTE,
		display: true,
		attribution: "agent",
		timestamp: 1,
		...(details ? { details } : {}),
	} as AgentMessage;
	const face = messageFace(message, ENV);
	if (!face) throw new Error("the approval message has no transcript face");
	return face;
}

describe("allow-once notice", () => {
	test("is one transcript line naming the allowed call", () => {
		for (const width of [100, 60]) {
			const rows = printRows(() => approvalFace(DETAILS).face(), width)
				.map(row => stripEscapes(row).trim())
				.filter(row => row !== "");
			expect(rows).toHaveLength(1);
			expect(rows[0]).toContain("Allowed once");
			expect(rows[0]).toContain(DETAILS.summary);
			for (const hidden of HIDDEN) expect(rows[0]).not.toContain(hidden);
		}
	});

	test("a message without details still shows the line, and never the note", () => {
		const rows = printRows(() => approvalFace(undefined).face(), 80)
			.map(row => stripEscapes(row).trim())
			.filter(row => row !== "");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("Allowed once");
		for (const hidden of HIDDEN) expect(rows[0]).not.toContain(hidden);
	});

	test("appears as a notice row in the native transcript", async () => {
		const ui = await nativeShell();
		await using _ = ui;
		ui.shell.transcript.append(() => approvalFace(DETAILS).face());
		const sent = JSON.stringify(ui.surface()?.main.map(node => ui.tree(node.id)));
		expect(sent).toContain("Allowed once");
		expect(sent).toContain(DETAILS.summary);
		expect(sent).not.toContain('"k":"card"');
		for (const hidden of HIDDEN) expect(sent).not.toContain(hidden);
	});

	test("is a /tree row naming the allowed call, found by searching for it", () => {
		const root = treeNode({
			type: "custom_message",
			customType: GUARD_APPROVAL_MESSAGE_TYPE,
			content: NOTE,
			details: DETAILS,
			display: true,
		});
		const rendered = renderTreeSelector({ roots: [root], currentLeafId: root.entry.id }, { rows: 60 });
		expect(rendered).toContain(`guard: allowed once: ${DETAILS.summary}`);
		expect(rendered).not.toContain(`[${GUARD_APPROVAL_MESSAGE_TYPE}]`);
		expect(rendered).not.toContain("Repeat that exact call");

		const search = entrySearchText(root.entry, undefined);
		expect(search).toContain(DETAILS.summary);
		expect(search).not.toContain("Repeat that exact call");
	});
});
