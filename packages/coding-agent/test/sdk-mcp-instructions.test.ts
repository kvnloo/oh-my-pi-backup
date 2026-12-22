import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { mcpCommandName } from "@oh-my-pi/pi-coding-agent/mcp/namespaces";
import { mcpToolNameParts } from "@oh-my-pi/pi-coding-agent/mcp/tool-names";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { GuardTranscriptEntry } from "@oh-my-pi/pi-coding-agent/guard/context";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { CONFIG_DIR_NAME, getAgentDir, getProjectDir, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils/dirs";
import { daemonLockHeld, IsolatedDaemon } from "./fixtures/daemon-harness";
import {
	BOUNDED_GUIDANCE_MODE,
	BOUNDED_GUIDANCE_TOOL_COUNT,
	CONTEXT_MODE_NO_INSTRUCTIONS_MODE,
	OVERSIZED_SCHEMA_MODE,
	SERVER_INSTRUCTIONS,
	TOOL_RESULT,
} from "./fixtures/instructions-mcp";
import { answer, transcript } from "./guard/harness";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

// Contract: a deferred interactive (`hasUI`) session runs MCP discovery off the
// first-paint path; the later `refreshMCPTools` rebuild adds one bounded route
// section for every mounted MCP tool plus any server instructions.
const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "instructions-mcp.ts");
const MCP_TOOL_NAME = "mcp__instr_do_thing";
/** Route line for the fixture's backtick-named tool: escaped label, normalized mount path. */
const DO_THING_ROUTE = '- `mcp__instr_do_thing` (MCP tool "do\\u0060thing")';
const MCP_ROUTE_SECTION = "## MCP Tool Commands";
const INSTRUCTIONS_SECTION = "## MCP Server Instructions";
const CONTEXT_MODE_ROUTE = '- `mcp__context_mode_ctx_execute` (MCP tool "ctx_execute")';
const CONTEXT_MODE_MCP_TOOL_NAME = "mcp__context_mode_ctx_execute";
const USER_APPEND_MARKER = "USER_APPEND_SENTINEL_7d13f2: prefer Bun APIs over Node APIs.";

/**
 * Polls `read` until `done` accepts its value or 12s elapse. Deferred discovery is
 * a real child-process handshake with no completion signal, so fake timers cannot drive it.
 */
async function eventually<T>(read: () => T, done: (value: T) => boolean): Promise<T> {
	const deadline = Date.now() + 12_000;
	let value = read();
	while (!done(value) && Date.now() < deadline) {
		await Bun.sleep(10);
		value = read();
	}
	return value;
}

const server = (...args: string[]): MCPStdioServerConfig => ({
	type: "stdio",
	command: process.execPath,
	args: [FIXTURE_PATH, ...args],
});
const sessionInstructions = (text: string): GuardTranscriptEntry => ({
	author: "developer",
	label: "session instructions",
	text,
});
const promptOf = (session: AgentSession) => session.systemPrompt.join("\n");
const textOf = (result: { content: { type: string; text?: string }[] } | undefined) =>
	result?.content.find(part => part.type === "text")?.text;

describe("createAgentSession MCP server instructions (deferred UI)", () => {
	let tempDir: string;
	let authStorage: ai.AuthStorage;
	let modelRegistry: ModelRegistry;
	// Discovery resolves user-level MCP config through the process-global agent
	// directory; redirect it and os.homedir() so only the fixture server spawns.
	let originalAgentDir: string;
	let isolatedHome: string;

	beforeAll(async () => {
		isolatedHome = path.join(os.tmpdir(), `pi-sdk-mcp-instr-home-${Snowflake.next()}`);
		const isolatedAgentDir = path.join(isolatedHome, ".omp", "agent");
		fs.mkdirSync(isolatedAgentDir, { recursive: true });
		originalAgentDir = getAgentDir();
		setAgentDir(isolatedAgentDir);
		authStorage = await ai.AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		// Release `<isolatedAgentDir>/models.db` so Windows can delete the isolated home.
		closeModelCache();
		setAgentDir(originalAgentDir);
		removeSyncWithRetries(isolatedHome);
	});

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-mcp-instr-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		spyOn(os, "homedir").mockReturnValue(isolatedHome);
		writeServers({ instr: server() });
	});

	afterEach(() => {
		removeSyncWithRetries(tempDir);
		mock.restore();
	});

	function writeServers(servers: Record<string, MCPStdioServerConfig & { instructions?: boolean }>) {
		fs.writeFileSync(path.join(tempDir, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
	}

	/**
	 * `settings` defaults to a zero startup window, which (without `hasUI`) waits for the
	 * fixture to connect during creation, so the first prompt already carries its state.
	 */
	async function withSession<T>(
		options: Partial<CreateAgentSessionOptions>,
		run: (session: AgentSession) => Promise<T>,
	): Promise<T> {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(options.hasUI ? {} : { "mcp.startupTimeoutMs": 0 }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			enableMCP: true,
			...options,
		});
		try {
			return await run(session);
		} finally {
			await session.dispose();
		}
	}

	async function withReviewSession<T>(
		options: Partial<CreateAgentSessionOptions>,
		run: (session: AgentSession, review: (command: string) => Promise<string>) => Promise<T>,
	): Promise<T> {
		const settings = Settings.isolated({
			"mcp.startupTimeoutMs": 0,
			"models.offline": true,
			"tools.approvalMode": "guard",
		});
		authStorage.keys.setRuntime("openai", "operator-review-test");
		using completion = spyOn(ai, "completeSimple").mockImplementation(async () => createAssistantMessage(answer()));
		try {
			return await withSession({ settings, sessionManager: SessionManager.inMemory(tempDir), ...options }, session =>
				run(session, async command => {
					completion.mockClear();
					await session.getToolByName("bash")!.execute(crypto.randomUUID(), { command });
					expect(completion).toHaveBeenCalledTimes(1);
					const [message, ...rest] = completion.mock.calls[0][1].messages;
					expect(rest).toEqual([]);
					if (typeof message.content !== "string") throw new Error("Expected the review to send plain text");
					return message.content;
				}),
			);
		} finally {
			authStorage.keys.removeRuntime("openai");
		}
	}

	it("omits an opted-out server's instructions and the empty heading, and keeps its tools", async () => {
		writeServers({ instr: { ...server(), instructions: false } });
		await withSession({}, async session => {
			expect(promptOf(session)).not.toContain(SERVER_INSTRUCTIONS);
			expect(promptOf(session)).not.toContain(INSTRUCTIONS_SECTION);
			expect(textOf(await session.getToolByName(MCP_TOOL_NAME)?.execute("opted-out", {}))).toBe(TOOL_RESULT);
		});
	}, 20_000);

	// A daemon the test runner reached would be the user's: another process re-execs it into
	// its own build at any time, dropping this session's links mid-connect.
	it("hosts its MCP servers in-process and never starts a daemon", async () => {
		const daemon = await IsolatedDaemon.create();
		try {
			await withSession({}, async session => {
				expect(textOf(await session.getToolByName(MCP_TOOL_NAME)?.execute("in-process", {}))).toBe(TOOL_RESULT);
			});
			expect(daemonLockHeld()).toBe(false);
		} finally {
			await daemon.dispose();
		}
	}, 20_000);

	it("keeps other servers' instructions when one server opts out", async () => {
		writeServers({ instr: { ...server(), instructions: false }, other: server("--other") });
		await withSession({}, async session => {
			const prompt = promptOf(session);
			expect(prompt).toContain(`### other\n${SERVER_INSTRUCTIONS}`);
			expect(prompt).not.toContain("### instr");
			expect(prompt.split(SERVER_INSTRUCTIONS)).toHaveLength(2);
		});
	}, 20_000);

	it("folds server instructions and routes into the prompt once deferred discovery connects", async () => {
		await withSession({ hasUI: true }, async session => {
			expect(promptOf(session)).not.toContain(SERVER_INSTRUCTIONS);
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(SERVER_INSTRUCTIONS) && text.includes(DO_THING_ROUTE),
			);
			expect(prompt).toContain(SERVER_INSTRUCTIONS);
			expect(prompt).toContain(DO_THING_ROUTE);
		});
	}, 20_000);

	it("keeps the user append prompt out of the MCP instructions section", async () => {
		await withSession({ appendSystemPrompt: USER_APPEND_MARKER }, async session => {
			const prompt = promptOf(session);
			const boundary = prompt.indexOf("\n## User Instructions\n\n");
			expect(boundary).toBeGreaterThan(prompt.indexOf(SERVER_INSTRUCTIONS));
			expect(prompt.slice(prompt.indexOf(INSTRUCTIONS_SECTION), boundary)).not.toContain(USER_APPEND_MARKER);
			expect(prompt.slice(boundary)).toContain(USER_APPEND_MARKER);
		});
	}, 20_000);

	it.each([true, false])("respects the session's auto-approve pin (%s) when switching modes", async autoApprove => {
		const settings = Settings.isolated({ "models.offline": true, "tools.approvalMode": "write" });
		await withSession({ settings, autoApprove, enableMCP: false }, async session => {
			expect(session.approvalModePinned).toBe(autoApprove);
			expect(session.setApprovalMode("guard")).toBe(!autoApprove);
			expect(session.approvalMode).toBe(autoApprove ? "yolo" : "guard");
			expect(session.guardDelegation() !== undefined).toBe(!autoApprove);
			expect(session.guard.modelStatus !== undefined).toBe(!autoApprove);
		});
	});

	it("shows the reviewer an earlier write and reports the decision to session subscribers", async () => {
		await withReviewSession({ enableMCP: false }, async (session, review) => {
			const content = `${"x".repeat(2_000)}private destination${"y".repeat(1_000)}`;
			session.sessionManager.appendMessage({
				...createAssistantMessage(""),
				content: [{ type: "toolCall", id: "prior", name: "write", arguments: { path: "build.sh", content } }],
			});
			const phases: string[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "guard_review") phases.push(event.phase);
			});
			try {
				expect(await review("printf verify")).toContain(content);
				expect(phases).toEqual(["start", "end"]);
			} finally {
				unsubscribe();
			}
		});
	});

	it("reviews and delegates the explicit operator append without promoting MCP or child instructions", async () => {
		const delegation = await withReviewSession(
			{ appendSystemPrompt: USER_APPEND_MARKER },
			async (session, review) => {
				expect(promptOf(session)).toContain(SERVER_INSTRUCTIONS);
				const evidence = await review("printf operator");
				expect(transcript(evidence)[0]).toMatchObject(sessionInstructions(USER_APPEND_MARKER));
				expect(evidence).not.toContain(SERVER_INSTRUCTIONS);
				const inherited = session.guardDelegation();
				expect(inherited?.entries).toEqual([sessionInstructions(USER_APPEND_MARKER)]);
				return inherited;
			},
		);
		const assignment = "CHILD_APPEND_SENTINEL: use the inherited workspace.";
		await withReviewSession(
			{ enableMCP: false, taskDepth: 1, appendSystemPrompt: assignment, guardDelegation: delegation },
			async (session, review) => {
				expect(promptOf(session)).toContain(assignment);
				const evidence = await review("printf child");
				expect(evidence).toContain(USER_APPEND_MARKER);
				expect(evidence).not.toContain(assignment);
			},
		);
	}, 20_000);

	it("refreshes reviewer evidence and delegation when the explicit append file changes", async () => {
		const file = path.join(tempDir, "operator.md");
		await Bun.write(file, USER_APPEND_MARKER);
		await withReviewSession({ promptFiles: { appendSystemPromptFile: file } }, async (session, review) => {
			expect(await review("printf before")).toContain(USER_APPEND_MARKER);
			const updated = "OPERATOR_RELOAD_SENTINEL: use Node APIs.";
			await Bun.write(file, updated);
			await session.proposeHeadRefresh(() => false);
			expect(session.guardDelegation()?.entries).toContainEqual(sessionInstructions(USER_APPEND_MARKER));
			await session.foldHead();
			const evidence = await review("printf after");
			expect(evidence).toContain(updated);
			expect(evidence).not.toContain(USER_APPEND_MARKER);
			expect(session.guardDelegation()?.entries).toContainEqual(sessionInstructions(updated));
		});
	}, 20_000);

	it("keeps discovered APPEND_SYSTEM.md out of operator authority", async () => {
		const priorProjectDir = getProjectDir();
		const discovered = "DISCOVERED_APPEND_SENTINEL: use project formatting.";
		await Bun.write(path.join(tempDir, CONFIG_DIR_NAME, "APPEND_SYSTEM.md"), discovered);
		setProjectDir(tempDir);
		try {
			await withReviewSession({ promptFiles: {} }, async (session, review) => {
				expect(promptOf(session)).toContain(discovered);
				const evidence = await review("printf project");
				expect(evidence).not.toContain(discovered);
				expect(session.guardDelegation()?.entries).not.toContainEqual(
					expect.objectContaining({ author: "developer" }),
				);
			});
		} finally {
			setProjectDir(priorProjectDir);
		}
	}, 20_000);

	it("renders a mounted Context Mode route when initialize omits instructions", async () => {
		writeServers({ "context-mode": server(CONTEXT_MODE_NO_INSTRUCTIONS_MODE) });
		await withSession({ hasUI: true }, async session => {
			expect(promptOf(session)).not.toContain(CONTEXT_MODE_ROUTE);
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(CONTEXT_MODE_ROUTE),
			);
			expect(prompt).toContain(CONTEXT_MODE_ROUTE);
			expect(session.getToolCommandEntries().map(entry => entry.name)).toContain(CONTEXT_MODE_MCP_TOOL_NAME);
			expect(session.getActiveToolNames()).not.toContain(CONTEXT_MODE_MCP_TOOL_NAME);
			expect(prompt.split(MCP_ROUTE_SECTION)).toHaveLength(2);
			expect(prompt).not.toContain(INSTRUCTIONS_SECTION);
		});
	}, 20_000);

	it("bounds mounted route guidance deterministically and lists the live command inventory", async () => {
		writeServers({ instr: server(BOUNDED_GUIDANCE_MODE) });
		const settings = Settings.isolated({ "mcp.namespaceThreshold": 0 });
		await withSession({ hasUI: true, settings }, async session => {
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(SERVER_INSTRUCTIONS) && text.includes(MCP_ROUTE_SECTION),
			);
			const lines = prompt.split("\n");
			const renderedMappings = lines.filter(line => line.includes('(MCP tool "row_'));
			expect(renderedMappings).toHaveLength(64);
			expect(renderedMappings[0]).toBe(
				'- `mcp__instr_row_aa` (MCP tool "row_aa") — Bounded guidance fixture tool aa.',
			);
			expect(renderedMappings[63]).toBe(
				'- `mcp__instr_row_cl` (MCP tool "row_cl") — Bounded guidance fixture tool cl.',
			);
			expect(prompt).toContain("omitted");
			// The tool the bound omits still appears once, on its catalog line.
			const omittedLine = lines.find(
				line => line.includes("mcp__instr_row_cm") && line.includes("Bounded guidance fixture tool cm."),
			);
			expect(omittedLine).not.toContain("(MCP tool");
			const mountedRows = session
				.getToolCommandEntries()
				.map(entry => entry.name)
				.filter(name => name.startsWith("mcp__instr_row_"));
			expect(mountedRows).toHaveLength(BOUNDED_GUIDANCE_TOOL_COUNT);
			const listings = (name: string) => lines.filter(line => line.includes(`\`${name}\``)).length;
			expect(mountedRows.filter(name => listings(name) !== 1)).toEqual([]);
		});
	}, 20_000);

	it("collapses a server above the namespace threshold into one bash command", async () => {
		writeServers({ instr: server(BOUNDED_GUIDANCE_MODE) });
		const command = mcpCommandName(mcpToolNameParts("instr", "row_aa").server);
		await withSession({ hasUI: true }, async session => {
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(SERVER_INSTRUCTIONS) && text.includes(`- \`${command}\``),
			);
			const entries = session
				.getToolCommandEntries()
				.map(entry => entry.name)
				.filter(name => name === command || name.startsWith("mcp__instr_"));
			expect(entries).toEqual([command]);
			expect(prompt.split("\n").filter(line => line.startsWith(`- \`${command}\``))).toHaveLength(1);
			expect(prompt).not.toContain("mcp__instr_");
			expect(prompt).not.toContain(MCP_ROUTE_SECTION);
		});
	}, 20_000);

	it.each([
		{ name: "inlined docs keep only the name mapping", mode: [], heading: true, route: DO_THING_ROUTE },
		{
			name: "docs overflowing the cap fall back to one route line with the summary",
			mode: [OVERSIZED_SCHEMA_MODE],
			heading: false,
			route: `${DO_THING_ROUTE} — Fixture tool returning a deterministic sentinel.`,
		},
	])(
		"inline command docs: $name",
		async ({ mode, heading, route }) => {
			writeServers({ instr: server(...mode) });
			const settings = Settings.isolated({ "tools.commandDocs": "inline", "mcp.startupTimeoutMs": 0 });
			await withSession({ settings }, async session => {
				const prompt = promptOf(session);
				expect(prompt.includes("## mcp__instr_do_thing")).toBe(heading);
				expect(prompt.split("\n")).toContain(route);
				if (!heading) expect(prompt.split("\n").filter(line => line.includes(MCP_TOOL_NAME))).toEqual([route]);
			});
		},
		20_000,
	);

	it("keeps deferred MCP tools top-level when the CLI list omits bash", async () => {
		await withSession({ hasUI: true, toolNames: ["read"] }, async session => {
			const activeNames = await eventually(
				() => session.getActiveToolNames(),
				names => names.includes(MCP_TOOL_NAME),
			);
			expect(activeNames).toContain("read");
			expect(activeNames).not.toContain("write");
			expect(activeNames).toContain(MCP_TOOL_NAME);
			expect(session.getToolCommandEntries()).toEqual([]);
			expect(textOf(await session.getToolByName(MCP_TOOL_NAME)?.execute("deferred", {}))).toBe(TOOL_RESULT);
		});
	}, 20_000);

	it("keeps an explicitly requested deferred MCP tool top-level after connection", async () => {
		await withSession({ hasUI: true, toolNames: ["read", MCP_TOOL_NAME] }, async session => {
			const activeNames = await eventually(
				() => session.getActiveToolNames(),
				names => names.includes(MCP_TOOL_NAME),
			);
			const prompt = await eventually(
				() => promptOf(session),
				text => text.includes(SERVER_INSTRUCTIONS),
			);
			expect(activeNames).toContain(MCP_TOOL_NAME);
			expect(session.getToolCommandEntries().map(entry => entry.name)).not.toContain(MCP_TOOL_NAME);
			expect(prompt).toContain(INSTRUCTIONS_SECTION);
			expect(prompt).toContain(SERVER_INSTRUCTIONS);
			expect(prompt).not.toContain(MCP_ROUTE_SECTION);
		});
	}, 20_000);

	it("mounts deferred tools when an explicit session includes bash", async () => {
		await withSession({ hasUI: true, toolNames: ["bash"] }, async session => {
			const mountedNames = await eventually(
				() => session.getToolCommandEntries().map(entry => entry.name),
				names => names.includes(MCP_TOOL_NAME),
			);
			expect(session.getActiveToolNames()).not.toContain("read");
			expect(session.getActiveToolNames()).not.toContain(MCP_TOOL_NAME);
			expect(mountedNames).toContain(MCP_TOOL_NAME);
		});
	}, 20_000);

	// Regression for #15705: connection order varies; the section must not follow
	// it, or every reorder rewrites the provider prompt cache.
	it("renders server instructions in name order regardless of connection order", async () => {
		const renderSection = async (connectOrder: string[]): Promise<string> => {
			const manager = new MCPManager(tempDir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
			let section = "";
			try {
				for (const name of connectOrder) await manager.connectServers({ [name]: server() }, {}, undefined, 0);
				await withSession({ settings: Settings.isolated({}), mcpManager: manager }, async session => {
					section = promptOf(session).slice(promptOf(session).indexOf(INSTRUCTIONS_SECTION));
				});
			} finally {
				await manager.disconnectAll();
			}
			return section;
		};

		const lateAlpha = await renderSection(["zeta", "alpha"]);
		expect(lateAlpha.indexOf("### alpha\n")).toBeGreaterThan(-1);
		expect(lateAlpha.indexOf("### alpha\n")).toBeLessThan(lateAlpha.indexOf("### zeta\n"));
		expect(await renderSection(["alpha", "zeta"])).toBe(lateAlpha);
	}, 30_000);

	// Regression for #16882: ACP sessions run with `enableMCP: false` and keep client
	// servers in a host-owned manager whose instructions reach the prompt via the host source.
	it("renders instructions from a host-owned manager when the session has no MCP of its own", async () => {
		const manager = new MCPManager(tempDir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		try {
			await withSession({ settings: Settings.isolated({}), enableMCP: false }, async session => {
				session.setMcpServerInstructionsSource(() => manager.getServerInstructions());
				await manager.connectServers({ demo: server() }, {}, undefined, 0);
				await session.refreshMCPTools(manager.getTools());
				expect(promptOf(session)).toContain(INSTRUCTIONS_SECTION);
				expect(promptOf(session)).toContain(`### demo\n${SERVER_INSTRUCTIONS}`);

				await manager.disconnectAll();
				await session.refreshMCPTools([]);
				expect(promptOf(session)).not.toContain(SERVER_INSTRUCTIONS);
			});
		} finally {
			await manager.disconnectAll();
		}
	}, 20_000);
});
