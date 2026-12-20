import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcLoopState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-loop";
import type { RpcSessionChangedFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

/** The rejection of a request to the RPC child, settled before `expect` sees it. */
async function rejectionOf(request: Promise<unknown>): Promise<unknown> {
	return await request.then(
		() => new Error("expected the request to fail"),
		(error: unknown) => error,
	);
}

/** Text of a user message, whether its content is a string or text blocks. */
function userText(message: { role: string; content?: unknown }): string | undefined {
	if (message.role !== "user") return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	return content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text")
		.map(block => block.text)
		.join("");
}

describe("RPC /loop", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	/** Starts the goal fixture as a real RPC child; the frames it sends are recorded in arrival order. */
	async function start(options: {
		script: "idle" | "slow-idle";
		loopMode?: "prompt" | "compact" | "reset";
		persist?: boolean;
		memory?: "mnemopi";
	}) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-loop-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
			cwd: directory,
			env: {
				PI_CODING_AGENT_DIR: directory,
				PI_NO_TITLE: "1",
				GOAL_RPC_CONTINUATION: "0",
				GOAL_RPC_SCRIPT: options.script,
				GOAL_RPC_LOOP_MODE: options.loopMode ?? "",
				GOAL_RPC_PERSIST: options.persist ? "1" : "0",
				GOAL_RPC_MEMORY: options.memory ?? "",
			},
		});
		await client.start();
		const rpc = client;
		const loops: Array<RpcLoopState | null> = [];
		const changes: RpcSessionChangedFrame[] = [];
		const notices: Array<{ type: string; level: string; message: string; source?: string }> = [];
		// One ordered log across frame kinds, for ordering assertions.
		const order: string[] = [];
		rpc.onLoopUpdated(loop => loops.push(loop));
		rpc.onSessionChanged(frame => {
			changes.push(frame);
			order.push(`changed:${frame.sessionId}`);
		});
		rpc.onSessionEvent(event => {
			if (event.type === "notice") notices.push(event as (typeof notices)[number]);
			if (event.type === "message_start") order.push(`message:${event.message.role}`);
			if (event.type === "thinking_level_changed") order.push("thinking_level_changed");
		});
		return { rpc, loops, changes, notices, order };
	}

	/** Runs `action`, then waits for the next session_settled frame. */
	async function untilSettled(rpc: RpcClient, label: string, action: () => Promise<unknown>): Promise<void> {
		const settled = Promise.withResolvers<void>();
		const unsubscribe = rpc.onSessionSettled(() => settled.resolve());
		try {
			await action();
			await withTimeout(settled.promise, 15_000, `${label} never settled`);
		} finally {
			unsubscribe();
		}
	}

	/** Resolves once `count` user messages with `text` have started. */
	function userMessagesStarted(rpc: RpcClient, text: string, count: number): Promise<void> {
		const seen = Promise.withResolvers<void>();
		let started = 0;
		const unsubscribe = rpc.onSessionEvent(event => {
			if (event.type === "message_start" && userText(event.message) === text && ++started === count) {
				unsubscribe();
				seen.resolve();
			}
		});
		return withTimeout(seen.promise, 15_000, `${count} "${text}" messages never started`);
	}

	async function userTexts(rpc: RpcClient): Promise<string[]> {
		return (await rpc.getMessages()).map(message => userText(message)).filter(text => text !== undefined);
	}

	test("a count limit re-sends the prompt that many times, then ends the loop", async () => {
		const { rpc, loops, notices } = await start({ script: "idle" });
		const ended = Promise.withResolvers<void>();
		rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		await rpc.prompt("/loop 2 say hi");
		await withTimeout(ended.promise, 15_000, "The loop never ended");
		await untilSettled(rpc, "Last turn", async () => {});

		expect(await userTexts(rpc)).toEqual(["say hi", "say hi", "say hi"]);
		expect(notices).toContainEqual({
			type: "notice",
			level: "info",
			source: "loop",
			message: "Loop limit reached. Loop mode disabled.",
		});
		expect(loops.at(-1)).toBeNull();
		const state = await rpc.getState();
		expect(state.loop).toBeNull();
		expect(state.isSettled).toBe(true);
		const goalTurns = (await rpc.getMessages()).filter(
			message => message.role === "custom" && message.customType === "goal-continuation",
		);
		expect(goalTurns).toEqual([]);
	}, 30_000);

	test("a bare /loop waits for a prompt; abort pauses it; the next prompt resumes it; /loop off ends it", async () => {
		const { rpc } = await start({ script: "slow-idle" });
		await rpc.promptAndWait("/loop");
		expect((await rpc.getState()).loop).toEqual({ state: "waiting" });

		// The first model call stalls, so the loop is running its first turn.
		await rpc.prompt("work");
		await rpc.promptAndWait("/goaltest-await-stall");
		expect((await rpc.getState()).loop).toEqual({ state: "running" });

		await untilSettled(rpc, "Aborted turn", () => rpc.abort());
		expect((await rpc.getState()).loop).toEqual({ state: "paused" });
		expect(await userTexts(rpc)).toEqual(["work"]);

		// The next prompt becomes the loop prompt; let it repeat once, then end the loop.
		const repeated = userMessagesStarted(rpc, "next", 2);
		await rpc.prompt("next");
		await repeated;
		expect((await rpc.getState()).loop?.state).toBe("running");
		await untilSettled(rpc, "Loop off", () => rpc.promptAndWait("/loop off"));
		expect((await rpc.getState()).loop).toBeNull();
		const texts = await userTexts(rpc);
		expect(texts[0]).toBe("work");
		expect(texts.slice(1).every(text => text === "next")).toBe(true);
		await rpc.getState();
		expect(await userTexts(rpc)).toEqual(texts);
	}, 30_000);

	test("a local extension command never becomes the loop prompt; the next prompt that reaches the agent does", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 1");
		await rpc.promptAndWait("/goaltest-navigate-here");
		expect((await rpc.getState()).loop).toMatchObject({ state: "waiting" });

		const ended = Promise.withResolvers<void>();
		rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		await rpc.prompt("task");
		await withTimeout(ended.promise, 15_000, "The loop never ended");
		await untilSettled(rpc, "Last turn", async () => {});
		expect(await userTexts(rpc)).toEqual(["task", "task"]);
	}, 30_000);

	test("an --until condition that succeeds ends the loop before the next iteration", async () => {
		const { rpc, notices } = await start({ script: "idle" });
		const ended = Promise.withResolvers<void>();
		rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		await rpc.prompt("/loop --until 'true' go");
		await withTimeout(ended.promise, 15_000, "The loop never ended");
		await untilSettled(rpc, "Last turn", async () => {});

		expect(await userTexts(rpc)).toEqual(["go"]);
		expect(notices.some(notice => notice.source === "loop")).toBe(true);
		expect((await rpc.getState()).loop).toBeNull();
	}, 30_000);

	test("a reset loop re-sends its prompt in a new session it announces with session_changed", async () => {
		const { rpc, changes } = await start({ script: "idle", loopMode: "reset" });
		const before = (await rpc.getState()).sessionId;
		const ended = Promise.withResolvers<void>();
		rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		await rpc.prompt("/loop 1 go");
		await withTimeout(ended.promise, 15_000, "The loop never ended");
		await untilSettled(rpc, "Last turn", async () => {});

		const state = await rpc.getState();
		expect(state.sessionId).not.toBe(before);
		expect(changes.map(change => change.sessionId)).toEqual([state.sessionId]);
		expect(await userTexts(rpc)).toEqual(["go"]);
		expect(state.loop).toBeNull();
	}, 30_000);

	// newSession runs its hooks after the switch reconciler; switchSession and branch run theirs before it.
	test.each(["new_session", "switch_session", "branch"] as const)(
		"%s: session_changed comes before the messages a session hook starts in the new transcript",
		async change => {
			const { rpc, order } = await start({ script: "idle", persist: true });
			await rpc.promptAndWait("hello");
			const first = await rpc.getState();
			// switch_session goes back to the first transcript from a second one.
			if (change === "switch_session") expect((await rpc.newSession()).cancelled).toBe(false);
			await rpc.promptAndWait("/goaltest-hook-turn");
			const hookStarted = Promise.withResolvers<void>();
			rpc.onSessionEvent(event => {
				if (event.type === "message_start" && event.message.role === "custom") hookStarted.resolve();
			});
			const mark = order.length;
			if (change === "new_session") expect((await rpc.newSession()).cancelled).toBe(false);
			else if (change === "switch_session") await rpc.switchSession({ sessionPath: first.sessionFile! });
			else {
				const entry = (await rpc.getBranchMessages()).find(message => message.text === "hello");
				expect((await rpc.branch(entry!.entryId)).cancelled).toBe(false);
			}
			await withTimeout(hookStarted.promise, 15_000, "The hook turn never started");

			// The hook's thinking-level event is sent while the hook runs, before switch and branch reconcile.
			const after = order.slice(mark);
			const sessionId = (await rpc.getState()).sessionId;
			if (change === "switch_session") expect(sessionId).toBe(first.sessionId);
			expect(after[0]).toBe(`changed:${sessionId}`);
			expect(after).toContain("thinking_level_changed");
			expect(after).toContain("message:custom");
			await untilSettled(rpc, "Hook turn", () => rpc.promptAndWait("/goaltest-release-hook"));
		},
		30_000,
	);

	test("a switch that fails after its hook ran announces the target, then the session it rolled back to", async () => {
		const { rpc, changes, order } = await start({ script: "idle", persist: true, memory: "mnemopi" });
		await rpc.promptAndWait("hello");
		const sessionBefore = (await rpc.getState()).sessionId;
		await rpc.promptAndWait("/goaltest-hook-turn");
		const mark = order.length;
		const target = path.join(directory!, "goaltest-prompt-fails.jsonl");
		const header = { type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString() };
		await Bun.write(target, `${JSON.stringify({ ...header, cwd: await fs.realpath(directory!) })}\n`);
		expect(await rejectionOf(rpc.switchSession({ sessionPath: target }))).toMatchObject({
			message: expect.stringContaining("goaltest: the system prompt rebuild failed"),
		});

		// The hook's event belongs to the target, so the target is announced first; the rollback corrects it.
		expect((await rpc.getState()).sessionId).toBe(sessionBefore);
		expect(order.slice(mark, mark + 2)).toEqual([`changed:${header.id}`, "thinking_level_changed"]);
		expect(changes.map(change => change.sessionId)).toEqual([header.id, sessionBefore]);
		await untilSettled(rpc, "Hook turn", () => rpc.promptAndWait("/goaltest-release-hook"));
	}, 30_000);

	test("a host session change ends the loop", async () => {
		const { rpc, notices } = await start({ script: "slow-idle" });
		await rpc.prompt("/loop 5 a");
		await rpc.promptAndWait("/goaltest-await-stall");
		await untilSettled(rpc, "New session", () => rpc.newSession());

		expect((await rpc.getState()).loop).toBeNull();
		expect(notices).toContainEqual({
			type: "notice",
			level: "info",
			source: "loop",
			message: "Loop mode disabled: the session changed.",
		});
		await untilSettled(rpc, "Prompt b", () => rpc.promptAndWait("b"));
		expect(await userTexts(rpc)).toEqual(["b"]);
	}, 30_000);

	test("a /loop with bad arguments is refused locally", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 0");
		const state = await rpc.getState();
		expect(state.loop).toBeNull();
		expect(await userTexts(rpc)).toEqual([]);
	}, 30_000);
});
