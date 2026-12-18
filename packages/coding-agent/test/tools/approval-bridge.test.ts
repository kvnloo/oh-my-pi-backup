import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createArchivePrelude } from "@oh-my-pi/pi-coding-agent/archive/prelude-definition";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type HostEvalPreludeDefinition, invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	authorizeBridgeSubject,
	ExtensionToolWrapper,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type ApprovalSubject, resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { getAgentDir, isRecord, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

let temp: TempDir;
let cwd: string;
let restricted: string;
let originalAgentDir: string;

beforeEach(() => {
	temp = TempDir.createSync("omp-approval-bridge-");
	cwd = temp.path();
	restricted = path.join(cwd, "restricted");
	fs.mkdirSync(restricted, { recursive: true });
	fs.mkdirSync(path.join(cwd, "open"), { recursive: true });
	originalAgentDir = getAgentDir();
	setAgentDir(path.join(cwd, "agent"));
});

afterEach(() => {
	setAgentDir(originalAgentDir);
	temp.removeSync();
});

/** Builds a tool context with inert defaults; `overrides` supply the fields a case cares about. */
function makeToolContext(overrides: Partial<AgentToolContext> & Pick<AgentToolContext, "settings" | "sessionManager">) {
	return {
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		...overrides,
	} as AgentToolContext;
}

/** An always-ask-cached session with a UI whose menu answers with the first option `pick` accepts. */
function cachedGrantHarness(
	pick: (option: string) => boolean,
	grantKind: string,
	buildPrelude: (
		session: ToolSession,
		invoke: () => Promise<{ content: { type: "text"; text: string }[] }>,
	) => HostEvalPreludeDefinition,
) {
	const select = vi.fn(async (_title: string, options: string[]) => {
		const choice = options.find(pick);
		if (!choice) throw new Error(`No ${grantKind} grant offered: ${options.join(" | ")}`);
		return choice;
	});
	const invoke = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
	const sessionMgr = SessionManager.inMemory(cwd);
	const session: ToolSession = {
		cwd,
		hasUI: true,
		settings,
		getSessionFile: () => null,
		getSessionId: () => sessionMgr.getSessionId(),
		getSessionSpawns: () => "*",
		getEvalPreludes: () => [prelude],
	};
	const prelude = buildPrelude(session, invoke);
	const ctx = makeToolContext({
		hasUI: true,
		ui: { select } as unknown as ExtensionUIContext,
		settings,
		sessionManager: sessionMgr,
	});
	return { session, ctx, select, invoke };
}

describe("approvalTouchesFilesystem and bridge authorization", () => {
	it("skips implicit cwd restriction when approvalTouchesFilesystem returns false while keeping explicit restriction paths", () => {
		const sandboxTool: ApprovalSubject = {
			name: "eval",
			approval: "read",
			approvalTouchesFilesystem: () => false,
			approvalRestrictionPaths: args =>
				isRecord(args) && typeof args.extraPath === "string" ? [args.extraPath] : undefined,
		};

		const restrictions = { restrictedFolders: [cwd, restricted], cwd };
		expect(resolveApproval(sandboxTool, {}, "yolo", {}, undefined, restrictions).policy).toBe("allow");
		expect(
			resolveApproval(
				sandboxTool,
				{ extraPath: path.join(restricted, "secret.txt") },
				"yolo",
				{},
				undefined,
				restrictions,
			),
		).toMatchObject({ policy: "prompt", source: "restriction" });
	});

	it("authorizeBridgeSubject fails closed without UI under always-ask and restrictedFolders before execution", async () => {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe tool",
			parameters: type({}),
			approval: "read",
			approvalCacheTargets: args =>
				isRecord(args) && typeof args.path === "string" ? [approvalTargetKey(cwd, args.path)!] : undefined,
			execute,
		};
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const sessionMgr = SessionManager.inMemory(cwd);
			const runner = new ExtensionRunner([], new ExtensionRuntime(), getAgentDir(), sessionMgr, modelRegistry);
			const wrapper = new ExtensionToolWrapper(tool, runner);
			const settings = Settings.isolated({
				"tools.approvalMode": "always-ask",
				"tools.restrictedFolders": [restricted],
			});
			const session = {
				cwd,
				settings,
				getSessionId: () => sessionMgr.getSessionId(),
				getExtensionRunner: () => runner,
			};

			await expect(
				authorizeBridgeSubject(
					wrapper,
					{ path: "restricted/secret.txt" },
					{
						session,
						toolCallId: "bridge-1",
						label: "probe",
						context: makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr }),
					},
				),
			).rejects.toThrow(/requires approval/i);
			expect(execute).not.toHaveBeenCalled();

			const directExecSubject: ApprovalSubject = {
				name: "direct_probe",
				approval: "exec",
			};
			await expect(
				authorizeBridgeSubject(
					directExecSubject,
					{},
					{
						session,
						toolCallId: "bridge-2",
						label: "direct_probe",
						context: makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr }),
					},
				),
			).rejects.toThrow(/requires approval/i);

			const restrictedDirectSubject: ApprovalSubject = {
				name: "direct_restricted",
				approval: "read",
				approvalRestrictionPaths: () => [path.join(restricted, "secret.txt")],
			};
			await expect(
				authorizeBridgeSubject(
					restrictedDirectSubject,
					{},
					{
						session,
						toolCallId: "bridge-3",
						label: "direct_restricted",
						context: makeToolContext({
							hasUI: false,
							settings: Settings.isolated({
								"tools.approvalMode": "yolo",
								"tools.restrictedFolders": [restricted],
							}),
							sessionManager: sessionMgr,
						}),
					},
				),
			).rejects.toThrow(/requires approval/i);
		} finally {
			authStorage.close();
		}
	});

	it("records always-ask-cached grants across invokeEvalPrelude calls via approvalCacheTargets", async () => {
		const targetFile = path.join(cwd, "open", "notes.txt");
		const siblingFile = path.join(cwd, "open", "sibling.txt");
		await Bun.write(targetFile, "hello\n");
		await Bun.write(siblingFile, "world\n");

		// Answer with the exact-file grant, not the directory grant the menu lists first.
		const { session, ctx, select, invoke } = cachedGrantHarness(
			option => option === "Approve File",
			"exact-file",
			(_session, invoke) => ({
				name: "notes",
				documentation: "Read notes.",
				javascript: "",
				python: "",
				exports: ["notes"],
				approval: "read",
				approvalCacheTargets: args => {
					const p = isRecord(args) && typeof args.path === "string" ? args.path : undefined;
					const key = p ? approvalTargetKey(cwd, p) : undefined;
					return key ? [key] : undefined;
				},
				invoke,
			}),
		);

		await invokeEvalPrelude("notes", { path: "open/notes.txt" }, { session, toolCallId: "p-1", context: ctx });
		await invokeEvalPrelude("notes", { path: "open/notes.txt" }, { session, toolCallId: "p-2", context: ctx });

		expect(select).toHaveBeenCalledTimes(1);
		expect(invoke).toHaveBeenCalledTimes(2);

		// A file grant covers that file only: a sibling in the same directory still prompts.
		await invokeEvalPrelude("notes", { path: "open/sibling.txt" }, { session, toolCallId: "p-3", context: ctx });
		expect(select).toHaveBeenCalledTimes(2);
		expect(invoke).toHaveBeenCalledTimes(3);
	});

	it("does not let an approved single-project archive call satisfy a later all-projects call", async () => {
		const openDir = path.join(cwd, "open");
		// The real archive prelude decides the cache targets; only the host call itself is stubbed.
		const { session, ctx, select, invoke } = cachedGrantHarness(
			option => option.startsWith("Approve Directory"),
			"directory",
			(session, invoke) => ({ ...createArchivePrelude(session), invoke }),
		);

		await invokeEvalPrelude(
			"archive",
			{ action: "sessions", project: openDir },
			{ session, toolCallId: "a-1", context: ctx },
		);
		expect(select).toHaveBeenCalledTimes(1);

		// Repeating the same project is remembered.
		await invokeEvalPrelude(
			"archive",
			{ action: "sessions", project: openDir },
			{ session, toolCallId: "a-2", context: ctx },
		);
		expect(select).toHaveBeenCalledTimes(1);

		// All projects is a wider read than the granted one, so it prompts again.
		await invokeEvalPrelude(
			"archive",
			{ action: "sessions", project: "*" },
			{ session, toolCallId: "a-3", context: ctx },
		);
		expect(select).toHaveBeenCalledTimes(2);
		expect(invoke).toHaveBeenCalledTimes(3);
	});
});
