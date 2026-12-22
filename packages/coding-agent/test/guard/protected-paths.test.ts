import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";

// Resolution never touches the disk. The directory sits outside the OS temp directory, which `guard` also trusts.
const cwd = path.join(os.homedir(), "pi-guard-protected", "work");

/**
 * How `guard` routes a write-tier call run from `root` that reports `targets` (paths relative to `root`,
 * absolute paths or URLs) and, when given, names `touched` as the files it really rewrites.
 */
function route(root: string, targets: string[], touched?: string[]) {
	const key = (target: string) => (target.includes("://") ? target : approvalTargetKey(root, target)!);
	const tool = {
		name: "write",
		approval: "write" as const,
		approvalCacheTargets: () => targets.map(key),
		...(touched && { touchedFiles: () => touched.map(key) }),
	};
	const { policy, source, reason } = resolveApproval(tool, {}, "guard", undefined, undefined, {
		restrictedFolders: [],
		cwd: root,
	});
	return { policy, source, reason };
}

describe("paths guard mode never writes unreviewed", () => {
	it.each([
		".git/hooks/pre-commit",
		".git/config",
		".omp/config.yml",
		".pi/settings.json",
		".claude/settings.json",
		".codex/config.toml",
		".cursor/rules/style.mdc",
		".agents/skills/deploy/SKILL.md",
		".agent/SYSTEM.md",
		".agent/other.yml",
		".mcp.json",
		"nested/mcp.json",
		".envrc",
		".husky/pre-commit",
		"AGENTS.md",
		"packages/app/CLAUDE.md",
		"docs/GEMINI.md",
		"packages/app/agents.md",
	])("sends a write to %s inside the session directory to the reviewer, naming the path", target => {
		const routed = route(cwd, [target]);

		expect(routed).toMatchObject({ policy: "prompt", source: "mode" });
		expect(routed.reason).toContain(path.basename(target));
	});

	it("sends a protected name in the temp directory to the reviewer", () => {
		const target = path.join(os.tmpdir(), "scratch", ".git", "config");

		expect(route(cwd, [target])).toMatchObject({ policy: "prompt", source: "mode" });
	});

	it.each(["src/a.ts", "docs/agents-guide.md", ".github/workflows/ci.yml"])("runs a write to %s", target => {
		expect(route(cwd, [target])).toMatchObject({ policy: "allow", source: "mode" });
	});

	it("treats a checkout below an agent directory as an ordinary workspace", () => {
		const worktree = path.join(os.homedir(), ".cursor", "worktrees", "repo");

		expect(route(worktree, ["src/a.ts"])).toMatchObject({ policy: "allow", source: "mode" });
		expect(route(worktree, [".git/config"])).toMatchObject({ policy: "prompt", source: "mode" });
	});
});

describe("internal URLs in guard mode", () => {
	it("runs a write to a sandbox-scoped URL", () => {
		expect(route(cwd, ["local://notes.md"])).toMatchObject({ policy: "allow", source: "mode" });
	});

	it.each(["vault://Notes/x.md", "cfg://tools.approvalMode"])("sends a write to %s to the reviewer", url => {
		expect(route(cwd, [url])).toMatchObject({ policy: "prompt", source: "mode" });
	});

	it("places a URL that rewrites a real file by that file", () => {
		const outside = path.join(os.homedir(), ".zshrc");

		expect(route(cwd, ["conflict://3"], ["src/a.ts"])).toMatchObject({ policy: "allow", source: "mode" });
		expect(route(cwd, ["conflict://3"], [outside])).toMatchObject({ policy: "prompt", source: "mode" });
	});
});
