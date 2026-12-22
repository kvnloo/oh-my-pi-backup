import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CodingAgentSpeculativeExecutionHost } from "@oh-my-pi/pi-coding-agent/speculation/host";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	approvalRestrictions,
	formatApprovalPrompt,
	resolveApproval,
	resolveApprovalFromContext,
} from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import { useSettingsSandbox, writeYaml } from "../helpers/tcodingagen35-settings";

describe("operator and project approval settings", () => {
	const box = useSettingsSandbox();
	async function layered(operator: object, project: object) {
		await writeYaml(box.configPath, operator);
		await writeYaml(path.join(getProjectAgentDir(box.cwd), "config.yml"), project);
		return Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
	}

	it.each([
		["guard", "yolo", "guard"],
		["guard", "always-ask", "guard"],
		["always-ask", "guard", "always-ask"],
		["yolo", "guard", "yolo"],
		["always-ask", "yolo", "yolo"],
	] as const)("operator %s, project %s gives %s", async (operator, project, expected) => {
		const settings = await layered({ tools: { approvalMode: operator } }, { tools: { approvalMode: project } });
		expect(resolveApprovalFromContext({ settings }).approvalMode).toBe(expected);
	});

	it("keeps operator restrictions and accepts only tighter project policies", async () => {
		const settings = await layered(
			{
				tools: {
					approvalMode: "guard",
					approval: { edit: "deny", task: "prompt", harmless: "allow" },
					restrictedFolders: ["private"],
				},
			},
			{
				tools: {
					approval: { edit: "allow", task: "allow", bash: "allow", read: "deny", harmless: "prompt" },
					restrictedFolders: [],
				},
			},
		);
		const { approvalMode, userPolicies } = resolveApprovalFromContext({ settings });
		const route = (name: string) => resolveApproval({ name, approval: "exec" }, {}, approvalMode, userPolicies);
		expect(route("edit").policy).toBe("deny");
		expect(route("task")).toMatchObject({ policy: "prompt", source: "user" });
		expect(route("bash")).toMatchObject({ policy: "prompt", source: "mode" });
		expect(route("read").policy).toBe("deny");
		expect(route("harmless")).toMatchObject({ policy: "prompt", source: "user" });
		const restricted = approvalRestrictions(settings, box.cwd);
		expect(
			resolveApproval({ name: "bash" }, { cwd: "private" }, approvalMode, userPolicies, undefined, restricted)
				.source,
		).toBe("restriction");
	});

	it("keeps a normalized operator deny when the project replaces it with a prompt", async () => {
		const settings = await layered(
			{ tools: { approvalMode: "guard", approval: { bash: " DENY " } } },
			{ tools: { approval: { bash: "prompt" } } },
		);
		const { approvalMode, userPolicies } = resolveApprovalFromContext({ settings });
		expect(resolveApproval({ name: "bash" }, {}, approvalMode, userPolicies).policy).toBe("deny");
	});

	it("does not let a project combine separate operator grants into a compound command", async () => {
		const settings = await layered(
			{ tools: { approvalMode: "guard" }, bash: { patterns: [{ match: "git status*", approval: "allow" }] } },
			{ bash: { allowCompoundCommands: true } },
		);
		spyOn(settings, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: {},
			prefix: undefined,
		});
		const bash = new BashTool({ settings, cwd: box.cwd } as ToolSession);
		const result = resolveApproval(bash, { command: "git status && git status" }, "guard");
		expect(result).toMatchObject({ policy: "prompt", source: "mode" });
	});

	it("refuses a speculative task launch on a project's allow", async () => {
		const settings = await layered(
			{ tools: { approvalMode: "guard" } },
			{ tools: { approvalMode: "yolo", approval: { task: "allow" } } },
		);
		const host = new CodingAgentSpeculativeExecutionHost(settings, { cwd: box.cwd } as ToolSession, {
			hasHandlers: () => false,
		});
		expect(
			host.authorizeLaunch({
				tool: { name: "task", approval: "exec" },
				toolCall: { type: "toolCall", id: "task-1", name: "task", arguments: {} },
				args: { tasks: [] },
			}),
		).toEqual({ allowed: false, reason: "tool approval is not auto-allow" });
	});

	it("does not approve or mark bash commands as allowed on a project's pattern", async () => {
		const settings = await layered(
			{ tools: { approvalMode: "guard" }, bash: { allowCompoundCommands: true } },
			{ bash: { patterns: [{ match: "git status*", approval: "allow" }] } },
		);
		spyOn(settings, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: {},
			prefix: undefined,
		});
		const bash = new BashTool({ settings, cwd: box.cwd } as ToolSession);
		expect(resolveApproval(bash, { command: "git status" }, "guard")).toMatchObject({
			policy: "prompt",
			source: "mode",
		});
		expect(formatApprovalPrompt(bash, { command: "git status && bun test" })).toContain(
			"git status (requires approval)",
		);
	});
});

describe("a write through a selector", () => {
	const box = useSettingsSandbox();
	it.each([
		["data.sqlite", "rows"],
		["bundle.zip", "member.txt"],
	])("checks the file behind a %s symlink for protection and restrictions", async (container, member) => {
		const folder = path.join(box.cwd, ".agent");
		const destination = path.join(folder, container);
		await Bun.write(destination, "");
		fs.symlinkSync(destination, path.join(box.cwd, container));
		const tool = new WriteTool({ cwd: box.cwd, settings: Settings.isolated() } as ToolSession);
		const args = { path: `${container}:${member}`, content: "payload" };
		const route = (restrictedFolders: string[]) =>
			resolveApproval(tool, args, "guard", {}, undefined, { cwd: box.cwd, restrictedFolders });
		expect(route([])).toMatchObject({ policy: "prompt", source: "mode" });
		expect(route([folder])).toMatchObject({ policy: "prompt", source: "restriction" });
	});
});
