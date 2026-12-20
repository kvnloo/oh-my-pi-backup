import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import {
	RpcLoopController,
	type RpcLoopResetOutcome,
	type RpcLoopSend,
	type RpcLoopSession,
	type RpcLoopState,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-loop";
import type { RpcSessionChangedFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { cfgLoopMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

/** The rejection of a request to the RPC child, settled before `expect` sees it. */
async function rejectionOf(request: Promise<unknown>): Promise<unknown> {
	return await request.then(
		() => new Error("expected the request to fail"),
		(error: unknown) => error,
	);
}

/** Resolves once `check` holds; fails after five seconds. */
async function eventually(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`${label} never happened`);
		await Bun.sleep(20);
	}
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

	async function skillTurns(rpc: RpcClient): Promise<number> {
		return (await rpc.getMessages()).filter(
			message => message.role === "custom" && message.customType === "skill-prompt",
		).length;
	}

	/** Resolves once the loop ended and the session settled after its last turn. */
	async function loopEnded(rpc: RpcClient, action: () => Promise<unknown>): Promise<void> {
		const ended = Promise.withResolvers<void>();
		const unsubscribe = rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		try {
			await action();
			await withTimeout(ended.promise, 15_000, "The loop never ended");
			await untilSettled(rpc, "Last turn", async () => {});
		} finally {
			unsubscribe();
		}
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

	test("/loop 2 /skill:x runs the skill as a skill, then repeats it twice", async () => {
		const { rpc } = await start({ script: "idle" });
		await loopEnded(rpc, () => rpc.prompt("/loop 2 /skill:goaltest"));
		expect(await skillTurns(rpc)).toBe(3);
		expect(await userTexts(rpc)).toEqual([]);
	}, 30_000);

	test("a skill prompt sent to a waiting loop becomes its loop prompt", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 1");
		await loopEnded(rpc, () => rpc.prompt("/skill:goaltest"));
		expect(await skillTurns(rpc)).toBe(2);
	}, 30_000);

	test("a prompt its preflight refuses leaves the loop waiting for the next one", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 1");
		await rpc.promptAndWait("/goaltest-drop-key");
		await rpc.prompt("refused").catch(() => {});
		await eventually(async () => (await rpc.getState()).loop?.state === "waiting", "The loop waiting again");
		await rpc.promptAndWait("/goaltest-restore-key");

		await loopEnded(rpc, () => rpc.prompt("task"));
		const texts = await userTexts(rpc);
		expect(texts.filter(text => text === "task")).toHaveLength(2);
		expect(texts.filter(text => text === "refused").length).toBeLessThan(2);
	}, 30_000);

	test("a queued prompt the host takes back is no longer the loop prompt", async () => {
		const { rpc } = await start({ script: "slow-idle" });
		// An unrelated turn streams, so the next prompt is queued behind it.
		await rpc.prompt("work");
		await rpc.promptAndWait("/goaltest-await-stall");
		await rpc.promptAndWait("/loop 1");
		await rpc.prompt("task", undefined, "followUp");
		await eventually(async () => (await rpc.getState()).loop?.state === "running", "The loop taking the prompt");

		await rpc.removeQueuedMessage("task", "followUp");
		expect((await rpc.getState()).loop).toEqual({ state: "waiting", limit: expect.anything() });
		await untilSettled(rpc, "Released turn", () => rpc.promptAndWait("/goaltest-release"));
		expect(await userTexts(rpc)).toEqual(["work"]);
		expect((await rpc.getState()).loop?.state).toBe("waiting");
	}, 30_000);

	test("a host prompt admitted while a reset prepares runs to its end; the reset follows it", async () => {
		const { rpc, changes } = await start({ script: "idle", loopMode: "reset" });
		const aborted: string[] = [];
		rpc.onSessionEvent(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			if (event.message.stopReason === "aborted") aborted.push(event.message.stopReason);
		});
		const switchHeld = Promise.withResolvers<void>();
		rpc.onSessionEvent(event => {
			if (event.type === "thinking_level_changed") switchHeld.resolve();
		});
		await rpc.promptAndWait("/goaltest-hold-before-switch");

		// The loop's reset reaches session_before_switch and is held there.
		const ended = Promise.withResolvers<void>();
		rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		await rpc.prompt("/loop 1 go");
		await withTimeout(switchHeld.promise, 15_000, "The reset never reached session_before_switch");

		// A host prompt is admitted in that window, and its turn is still running when the switch resumes.
		await rpc.prompt("goaltest stall me");
		await eventually(async () => (await rpc.getState()).isStreaming, "The host turn streaming");
		await rpc.promptAndWait("/goaltest-release-before-switch");
		await Bun.sleep(100);
		expect(changes).toEqual([]);

		// The host turn ends normally; only then does the reset happen and the loop send its prompt.
		await rpc.promptAndWait("/goaltest-release-hook");
		await withTimeout(ended.promise, 15_000, "The loop never ended");
		await untilSettled(rpc, "Last turn", async () => {});
		expect(aborted).toEqual([]);
		expect(changes).toHaveLength(1);
		expect(await userTexts(rpc)).toEqual(["go"]);
	}, 30_000);

	test("a /loop with bad arguments is refused locally", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 0");
		const state = await rpc.getState();
		expect(state.loop).toBeNull();
		expect(await userTexts(rpc)).toEqual([]);
	}, 30_000);
});

/** Mutable state of the fake session a unit-tested loop drives. */
interface FakeLoopState {
	sessionId: string;
	isCompacting: boolean;
	hasAdmittedSubmission: boolean;
	compactions: number;
	/** `waitForIdle` calls: one per readiness check of the controller. */
	idleChecks: number;
	/** Iterations the controller abandoned before sending. */
	drops: number;
}

/** A loop controller over a fake session, and what it sent and reported. */
interface FakeLoop {
	controller: RpcLoopController;
	state: FakeLoopState;
	sent: string[];
	notices: string[];
	/** The default send of `prompt`: it fails while another submission holds the session. */
	send(prompt: string): RpcLoopSend;
	/** Turns the loop on with `args` and lets its first prompt run and yield. */
	begin(args: string, prompt: string): Promise<void>;
}

describe("RpcLoopController", () => {
	const agentEnd = { type: "agent_end", messages: [] } as unknown as AgentSessionEvent;

	/**
	 * Builds a controller over a fake idle session whose busy fields the test flips.
	 *
	 * @param options the loop mode and the session steps a test overrides
	 * @returns the controller, the fake's state and what the loop sent and reported
	 */
	async function fakeLoop(options: {
		mode: "prompt" | "compact" | "reset";
		waitForIdle?: (fake: FakeLoop) => void;
		compact?: (fake: FakeLoop) => void;
		resetSession?: (fake: FakeLoop, sessionId: string) => Promise<RpcLoopResetOutcome>;
		prepare?: (fake: FakeLoop, prompt: string) => Promise<RpcLoopSend>;
	}): Promise<FakeLoop> {
		const settings = await Settings.init({ inMemory: true, cwd: os.tmpdir() });
		cfgLoopMode.set(settings, options.mode);
		const state: FakeLoopState = {
			sessionId: "first",
			isCompacting: false,
			hasAdmittedSubmission: false,
			compactions: 0,
			idleChecks: 0,
			drops: 0,
		};
		const session = {
			settings,
			sessionManager: {
				getSessionId: () => state.sessionId,
				getCwd: () => os.tmpdir(),
				getSessionFile: () => undefined,
			},
			isDisposed: false,
			isStreaming: false,
			isRunActive: false,
			get isCompacting() {
				return state.isCompacting;
			},
			get hasAdmittedSubmission() {
				return state.hasAdmittedSubmission;
			},
			queuedMessageCount: 0,
			isSessionTransitioning: false,
			waitForIdle: async () => {
				state.idleChecks++;
				options.waitForIdle?.(fake);
			},
			compact: async () => {
				state.compactions++;
				options.compact?.(fake);
			},
		};
		const controller = new RpcLoopController(session as unknown as RpcLoopSession, {
			onUpdate: () => {},
			onNotice: (_level, message) => fake.notices.push(message),
			onIterationDropped: () => {
				state.drops++;
			},
			resetSession: sessionId => options.resetSession?.(fake, sessionId) ?? Promise.resolve("cancelled"),
			prepare: async prompt => (options.prepare ? options.prepare(fake, prompt) : fake.send(prompt)),
		});
		const fake: FakeLoop = {
			controller,
			state,
			sent: [],
			notices: [],
			send: prompt => () => {
				if (state.isCompacting || state.hasAdmittedSubmission) return Promise.reject(new Error("AgentBusyError"));
				fake.sent.push(prompt);
				return Promise.resolve(true);
			},
			begin: async (args, prompt) => {
				controller.command(args);
				await controller.capture(prompt, async onReachedAgent => {
					onReachedAgent();
					return true;
				});
				controller.observe(agentEnd);
			},
		};
		return fake;
	}

	// The controller re-checks a compaction on a real timer, so these tests wait on its readiness checks.
	test("a compaction that starts while the --until gate runs holds the iteration until it ends", async () => {
		// The second readiness check is the one right after the gate.
		const { controller, state, sent, begin } = await fakeLoop({
			mode: "prompt",
			waitForIdle: fake => {
				if (fake.state.idleChecks === 2) fake.state.isCompacting = true;
			},
		});
		await begin("--until 'exit 1' go", "go");

		await eventually(() => state.idleChecks >= 4, "Two checks while compacting");
		expect(sent).toEqual([]);
		expect(controller.iterationPending).toBe(true);

		state.isCompacting = false;
		await eventually(() => sent.length === 1, "The held iteration");
		expect(sent).toEqual(["go"]);
		expect(controller.state?.state).toBe("running");
	});

	test("a host turn during the --until gate makes the gate run again before the loop counts", async () => {
		const flag = path.join(os.tmpdir(), `omp-loop-gate-${process.pid}-${Date.now()}`);
		const { controller, state, sent, begin } = await fakeLoop({ mode: "prompt" });
		try {
			await begin(`--until 'sleep 0.3; test -f ${flag}' go`, "go");
			// A host turn starts while the gate's command runs; the gate says "continue".
			await eventually(() => state.idleChecks >= 1, "The first readiness check");
			state.hasAdmittedSubmission = true;
			await eventually(() => state.idleChecks >= 3, "The loop waiting for the host turn");

			// The host turn meets the --until condition and yields.
			await Bun.write(flag, "");
			state.hasAdmittedSubmission = false;
			controller.observe(agentEnd);
			await eventually(() => controller.state === null, "The loop end");
			expect(sent).toEqual([]);
		} finally {
			await fs.rm(flag, { force: true });
		}
	});

	test("a host prompt admitted during a loop compaction runs first; the counted iteration follows it", async () => {
		const { controller, state, sent, begin } = await fakeLoop({
			mode: "compact",
			compact: fake => {
				fake.state.hasAdmittedSubmission = true;
			},
		});
		await begin("1 go", "go");
		await eventually(() => state.compactions === 1, "The loop compaction");
		const checks = state.idleChecks;
		await eventually(() => state.idleChecks >= checks + 2, "Two checks while the host prompt runs");
		expect(sent).toEqual([]);

		// The host turn yields; the iteration counted before it is sent, and only once.
		state.hasAdmittedSubmission = false;
		controller.observe(agentEnd);
		await eventually(() => sent.length === 1, "The counted iteration");
		controller.observe(agentEnd);
		await eventually(() => controller.state === null, "The loop end");
		expect(sent).toEqual(["go"]);
		expect(state.compactions).toBe(1);
	});

	test("a host prompt admitted just as the last readiness check returns holds the counted iteration", async () => {
		let armed = false;
		let busy = false;
		const fake = await fakeLoop({
			mode: "prompt",
			prepare: async (fake, prompt) => {
				armed = true;
				return fake.send(prompt);
			},
		});
		// The check after the build reads "idle"; a host prompt is admitted before the loop resumes from it.
		Object.defineProperty(fake.state, "hasAdmittedSubmission", {
			get: () => {
				if (armed && !busy) {
					armed = false;
					queueMicrotask(() => {
						busy = true;
						setTimeout(() => {
							busy = false;
						}, 50);
					});
				}
				return busy;
			},
		});
		await fake.begin("1 go", "go");
		await eventually(() => fake.sent.length === 1, "The held iteration");
		expect(fake.sent).toEqual(["go"]);
		expect(fake.state.drops).toBe(0);
	});

	test("/loop off just as the readiness check before a reset returns starts no reset", async () => {
		let resets = 0;
		let armed = true;
		const fake = await fakeLoop({
			mode: "reset",
			resetSession: async () => {
				resets++;
				return "cancelled";
			},
		});
		// The check right before the reset reads "idle"; /loop off lands before the loop resumes from it.
		Object.defineProperty(fake.state, "hasAdmittedSubmission", {
			get: () => {
				if (armed && fake.state.idleChecks === 1) {
					armed = false;
					queueMicrotask(() => fake.controller.command("off"));
				}
				return false;
			},
		});
		await fake.begin("3 go", "go");
		await eventually(() => fake.state.drops === 1, "The dropped iteration");
		expect(resets).toBe(0);
		expect(fake.controller.state).toBeNull();
	});

	test("an iteration whose prompt fails before its turn pauses the loop and says why", async () => {
		const { controller, notices, begin } = await fakeLoop({
			mode: "prompt",
			prepare: async () => () => Promise.reject(new Error("No API key for anthropic")),
		});
		await begin("3 go", "go");
		await eventually(() => controller.state?.state === "paused", "The paused loop");
		expect(notices).toEqual(["Loop prompt failed: No API key for anthropic. Loop paused."]);
	});

	test.each([
		["before", false],
		["after", true],
	] as const)("a reset that fails %s its session commits pauses the loop and says why", async (_label, committed) => {
		const { controller, state, sent, notices, begin } = await fakeLoop({
			mode: "reset",
			resetSession: async (fake, sessionId) => {
				if (committed) fake.state.sessionId = sessionId;
				throw new Error("flush failed");
			},
		});
		await begin("3 go", "go");
		await eventually(() => controller.state?.state === "paused", "The paused loop");
		expect(notices).toEqual(["Loop reset failed: flush failed. Loop paused."]);
		expect(sent).toEqual([]);
		// The paused loop still owns the transcript it is on: a host session check does not end it.
		controller.checkSession();
		expect(controller.state?.state).toBe("paused");
		expect(state.drops).toBe(1);
	});

	test("a reset that lands on another session than the one it created ends the loop", async () => {
		const { controller, state, sent, notices, begin } = await fakeLoop({
			mode: "reset",
			resetSession: async fake => {
				// Another session change commits while the reset runs.
				fake.state.sessionId = "foreign";
				fake.controller.checkSession();
				return "reset";
			},
		});
		await begin("3 go", "go");
		await eventually(() => state.drops === 1, "The dropped iteration");
		expect(controller.state).toBeNull();
		expect(sent).toEqual([]);
		expect(notices).toEqual(["Loop mode disabled: the session changed."]);
	});

	test("/loop off while a skill loop prompt is being built sends nothing", async () => {
		const building = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { controller, state, sent, begin } = await fakeLoop({
			mode: "prompt",
			prepare: async (fake, prompt) => {
				building.resolve();
				await release.promise;
				return fake.send(prompt);
			},
		});
		await begin("go", "/skill:x");
		await withTimeout(building.promise, 5_000, "The skill build never started");
		controller.command("off");
		release.resolve();
		await eventually(() => state.drops === 1, "The dropped iteration");
		expect(sent).toEqual([]);
		expect(controller.iterationPending).toBe(false);
	});

	test.each([
		["an abort", "paused", (controller: RpcLoopController): void => controller.stopForHostAbort()],
		["a new /loop prompt", "waiting", (controller: RpcLoopController): void => void controller.command("next")],
	] as const)(
		"a skill build that fails after %s leaves the loop it left behind alone",
		async (_label, expected, act) => {
			const building = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { controller, state, sent, notices, begin } = await fakeLoop({
				mode: "prompt",
				prepare: async () => {
					building.resolve();
					await release.promise;
					throw new Error("skill file vanished");
				},
			});
			await begin("go", "/skill:x");
			await withTimeout(building.promise, 5_000, "The skill build never started");
			act(controller);
			release.resolve();
			await eventually(() => state.drops === 1, "The dropped iteration");
			expect(controller.state?.state).toBe(expected);
			expect(notices).toEqual([]);
			expect(sent).toEqual([]);
		},
	);
});
