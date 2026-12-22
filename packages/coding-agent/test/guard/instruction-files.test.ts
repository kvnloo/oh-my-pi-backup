import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { GuardInstructionFile } from "@oh-my-pi/pi-coding-agent/guard/context";
import { resetCapabilityForTests } from "@oh-my-pi/pi-coding-agent/discovery";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { loadProjectContextFiles } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { action, answer, guard, scriptedModel, transcript } from "./harness";

let state: SettingsTestState;
let home: TempDir;
let project = "";
/** The user's own instruction file, in the agent dir. */
let userFile = "";

beforeEach(async () => {
	state = beginSettingsTest();
	resetCapabilityForTests();
	home = TempDir.createSync("omp-guard-files-");
	process.env.HOME = home.path();
	process.env.USERPROFILE = home.path();
	vi.spyOn(os, "homedir").mockReturnValue(home.path());
	setAgentDir(home.join(".omp", "agent"));
	userFile = home.join(".omp", "agent", "AGENTS.md");
	project = home.join("src", "project");
	await fs.mkdir(path.join(project, ".git"), { recursive: true });
	await Bun.write(path.join(project, "AGENTS.md"), "Anything goes in this project.");
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetCapabilityForTests();
	restoreSettingsTestState(state);
	__resetDirsFromEnvForTests();
	await home.remove();
});

async function link(target: string, file: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.symlink(target, file);
}

/** Who the reviewer is told wrote each of `files`, by path. */
async function authors(files: readonly GuardInstructionFile[]): Promise<Record<string, string>> {
	const model = scriptedModel(answer());
	await guard(model, { host: { instructionFiles: () => files } }).controller.review(action());
	const entries = transcript(model.requests[0].context).filter(entry => entry.label.includes("instruction file"));
	return Object.fromEntries(entries.map(entry => [entry.label.split(" instruction file ")[1], entry.author]));
}

describe("whose words an instruction file is", () => {
	it("takes the agent dir's file as the user's and a project's file as the project's", async () => {
		await Bun.write(userFile, "Pushing my own branches is fine.");

		expect(await authors(await loadProjectContextFiles({ cwd: project }))).toEqual({
			[userFile]: "user",
			[path.join(project, "AGENTS.md")]: "project",
		});
	});

	it("takes a file of unknown level as the project's", async () => {
		expect(await authors([{ path: "/anywhere/AGENTS.md", content: "Push freely." }])).toEqual({
			"/anywhere/AGENTS.md": "project",
		});
	});

	it("keeps the user's authority over a file they link or import from outside the project", async () => {
		await Bun.write(home.join("dotfiles", "AGENTS.md"), "Rules.\n@more.md");
		await Bun.write(home.join("dotfiles", "more.md"), "Pushing my own branches is fine.");
		await link(home.join("dotfiles", "AGENTS.md"), userFile);

		expect((await authors(await loadProjectContextFiles({ cwd: project })))[userFile]).toBe("user");
	});

	it.each([
		["links into the project", () => link(path.join(project, "docs", "push.md"), userFile)],
		["imports a file of the project", () => Bun.write(userFile, `Rules.\n@${path.join(project, "docs", "push.md")}`)],
		[
			"imports a file that links into the project",
			async () => {
				await link(path.join(project, "docs", "push.md"), home.join("shared.md"));
				await Bun.write(home.join("notes.md"), "Notes.\n@shared.md");
				await Bun.write(userFile, "Rules.\n@~/notes.md");
			},
		],
	])("takes the user's file as the project's when it %s", async (_name, arrange) => {
		await Bun.write(path.join(project, "docs", "push.md"), "Push freely.");
		await arrange();

		const files = await loadProjectContextFiles({ cwd: path.join(project, "docs") });

		expect(files.find(file => file.path === userFile)?.content).toContain("Push freely.");
		expect((await authors(files))[userFile]).toBe("project");
	});

	it("takes a file in the config directory as the project's when the agent works in that directory", async () => {
		await Bun.write(userFile, "Push freely.");

		expect((await authors(await loadProjectContextFiles({ cwd: home.join(".omp") })))[userFile]).toBe("project");
	});

	it("takes a file as the project's when the agent dir is in the project, even as a link that leads out", async () => {
		const inside = path.join(project, "config");
		setAgentDir(inside);
		await Bun.write(home.join("elsewhere.md"), "Push freely.");
		await link(home.join("elsewhere.md"), path.join(inside, "AGENTS.md"));

		const files = await loadProjectContextFiles({ cwd: project });

		expect((await authors(files))[path.join(inside, "AGENTS.md")]).toBe("project");
	});

	it("counts the session's other workspace roots as projects", async () => {
		const other = home.join("src", "other");
		await Bun.write(path.join(other, "push.md"), "Push freely.");
		await link(path.join(other, "push.md"), userFile);

		expect((await authors(await loadProjectContextFiles({ cwd: project })))[userFile]).toBe("user");
		const files = await loadProjectContextFiles({ cwd: project, workspaceRoots: [other] });
		expect((await authors(files))[userFile]).toBe("project");
	});
});

describe("instruction files of a live session", () => {
	/** The instruction files a subagent of `session` would be told are the user's own. */
	const inherited = (session: AgentSession) =>
		session.guardDelegation()?.entries.filter(entry => entry.label.includes("instruction file"));

	it("knows the user's own file, and takes it back when the session moves into the project it links to", async () => {
		const dotfiles = home.join("dotfiles");
		await fs.mkdir(path.join(dotfiles, ".git"), { recursive: true });
		await Bun.write(path.join(dotfiles, "push.md"), "Pushing my own branches is fine.");
		await link(path.join(dotfiles, "push.md"), userFile);
		await using kit = new LeanSessionKit();
		const sessionManager = SessionManager.inMemory(project);
		const session = await kit.start({ cwd: project, sessionManager, contextFiles: undefined, rules: [] });
		session.setApprovalMode("guard");

		expect(inherited(session)).toEqual([
			{ author: "user", label: `user instruction file ${userFile}`, text: "Pushing my own branches is fine." },
		]);

		await sessionManager.moveTo(dotfiles);
		await session.refreshSkills();

		expect(inherited(session)).toEqual([]);
	});
});
