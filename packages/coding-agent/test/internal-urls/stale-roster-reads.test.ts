/**
 * agent:// and history:// reads in a large session tree.
 *
 * Each directory such a read awaits is at least one event-loop turn. In a busy
 * process with 2,341 subagent transcripts in 360 directories one turn took
 * about 0.35 s, and a read that walked the tree waited 15 minutes to 2 hours:
 * the roster refresh rescanned every directory after any one agent ended, and
 * the agent:// lookup read the directory of every registered agent in turn.
 * A read awaits only the directories of what changed.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";

function transcript(id: string): string {
	return `${[
		JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id,
			timestamp: "2026-12-17T00:00:00.000Z",
			cwd: "/tmp",
		}),
		JSON.stringify({
			type: "session_init",
			id: `si-${id}`,
			parentId: null,
			timestamp: "2026-12-17T00:00:01.000Z",
			systemPrompt: "review",
			task: `task of ${id}`,
			tools: ["read"],
		}),
	].join("\n")}\n`;
}

/** Record each directory read through either promise API, as both the roster scan and the agent:// lookup use one. */
function recordAwaitedReaddirs(readdirs: string[]): void {
	const realReaddir = fsp.readdir;
	const record = ((target: fs.PathLike, options?: unknown) => {
		readdirs.push(String(target));
		return realReaddir(target, options as never);
	}) as unknown as typeof fsp.readdir;
	vi.spyOn(fs.promises, "readdir").mockImplementation(record);
	vi.spyOn(fsp, "readdir").mockImplementation(record);
}

let tempDir: TempDir;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir = TempDir.createSync("@omp-stale-roster-reads-");
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir.removeSync();
});

/** Root transcript with Worker (output published), Lead with Lead.Helper (output published), and Other with Other.Child. */
function writeTree(root: string): { rootFile: string; rootDir: string } {
	const rootFile = path.join(root, "main.jsonl");
	const rootDir = rootFile.slice(0, -".jsonl".length);
	const leadDir = path.join(rootDir, "Lead");
	const otherDir = path.join(rootDir, "Other");
	fs.mkdirSync(leadDir, { recursive: true });
	fs.mkdirSync(otherDir, { recursive: true });
	fs.writeFileSync(
		rootFile,
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "main", timestamp: "2026-12-17T00:00:00.000Z", cwd: "/tmp" })}\n`,
	);
	fs.writeFileSync(path.join(rootDir, "Worker.jsonl"), transcript("worker"));
	fs.writeFileSync(path.join(rootDir, "Worker.md"), "worker output\n");
	fs.writeFileSync(path.join(rootDir, "Lead.jsonl"), transcript("lead"));
	fs.writeFileSync(path.join(leadDir, "Lead.Helper.jsonl"), transcript("helper"));
	fs.writeFileSync(path.join(leadDir, "Lead.Helper.md"), "helper output\n");
	fs.writeFileSync(path.join(rootDir, "Other.jsonl"), transcript("other"));
	fs.writeFileSync(path.join(otherDir, "Other.Child.jsonl"), transcript("other-child"));
	return { rootFile, rootDir };
}

it("agent:// and history:// reads after an agent ends await no directory of the unchanged tree", async () => {
	const root = tempDir.path();
	const { rootFile, rootDir } = writeTree(root);
	const registry = AgentRegistry.global();
	await ensurePersistedRoster(registry, rootFile);
	expect(registry.get("Other.Child")?.status).toBe("parked");

	// Worker ends: the registry drops its ref, which makes the roster stale.
	expect(registry.unregister("Worker")).toBe(true);
	const readdirs: string[] = [];
	recordAwaitedReaddirs(readdirs);
	const router = InternalUrlRouter.instance();
	const context = { cwd: root, sessionFile: rootFile };

	const output = await router.resolve("agent://Lead.Helper", context);
	expect(output.content).toBe("helper output\n");
	const history = await router.resolve("history://Lead.Helper", context);
	expect(history.content).toContain("Lead.Helper (parked)");

	// At most Worker's own directory is read again, to restore Worker.
	expect(registry.get("Worker")?.status).toBe("parked");
	expect(readdirs.filter(target => target !== rootDir)).toEqual([]);
});

it("agent:// completion reads the agents' output directories in place", async () => {
	const { rootFile } = writeTree(tempDir.path());
	await ensurePersistedRoster(AgentRegistry.global(), rootFile);
	const readdirs: string[] = [];
	recordAwaitedReaddirs(readdirs);
	// Completion runs as a reference is typed. It lists the directory of every
	// registered agent; awaiting each listing took 14.5 s for 2,400 agents with
	// the event loop blocked 20 ms a turn.
	const completions = await new AgentProtocolHandler().complete();
	// No Main ref here names the root's own directory, so Worker.md beside it is not offered.
	expect(completions.map(completion => completion.value)).toEqual(["Lead.Helper"]);
	expect(readdirs).toEqual([]);
});
