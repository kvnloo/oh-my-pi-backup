/**
 * Loop mode for RPC hosts (`--mode rpc` and `--mode rpc-ui`).
 *
 * The TUI keeps `/loop` state in `InteractiveMode`; this controller is its RPC
 * counterpart. It re-sends the loop prompt after every yield, keyed to agent
 * lifecycle events instead of an editor idle timer, and reuses the shared
 * parser, budget and `--while`/`--until` evaluator. A host abort pauses the
 * loop, and a transcript change it did not make itself ends it.
 */
import { ManualCompactionNoOpError } from "@oh-my-pi/pi-agent-core/compaction";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import type { LoopCommandResult } from "../../slash-commands/types";
import { evaluateLoopCondition } from "../loop-condition";
import {
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	isLoopDurationExpired,
	isLoopLimitExhausted,
	parseLoopArgs,
} from "../loop-limit";
import { cfgLoopConditionTimeoutMs, cfgLoopMode } from "../settings";
import type { LoopConditionConfig, LoopLimitRuntime } from "../view-model/status-line/loop";

/** Loop mode as hosts see it; the prompt text stays out of it. */
export interface RpcLoopState {
	state: "waiting" | "running" | "paused";
	limit?: LoopLimitRuntime;
	condition?: LoopConditionConfig;
}

/** The session surface a loop drives: idle checks, prompting, compaction and the transcript it belongs to. */
export type RpcLoopSession = Pick<
	AgentSession,
	| "settings"
	| "sessionManager"
	| "isDisposed"
	| "isStreaming"
	| "isRunActive"
	| "isCompacting"
	| "hasAdmittedSubmission"
	| "queuedMessageCount"
	| "isSessionTransitioning"
	| "waitForIdle"
	| "prompt"
	| "compact"
>;

/** What the controller asks of the RPC host. */
export interface RpcLoopHooks {
	/** A state change, sent as `loop_updated`. */
	onUpdate(state: RpcLoopState | null): void;
	/** Why the loop ended, sent as a `notice` with source "loop". */
	onNotice(level: "info" | "warning", message: string): void;
	/** A scheduled iteration was abandoned before it started a turn: re-check settlement. */
	onIterationDropped(): void;
	/** Start a new session for a `reset` loop; true when the transcript changed. */
	resetSession(): Promise<boolean>;
}

const LIMIT_REACHED = "Loop limit reached. Loop mode disabled.";

export class RpcLoopController {
	readonly #session: RpcLoopSession;
	readonly #hooks: RpcLoopHooks;
	#enabled = false;
	#paused = false;
	#prompt: string | undefined;
	#limit: LoopLimitRuntime | undefined;
	#condition: LoopConditionConfig | undefined;
	/** Transcript the loop belongs to; another transcript ends the loop. */
	#sessionId: string | undefined;
	/** Bumped by every pause, prompt change or end; a waiting iteration from before is void. */
	#generation = 0;
	/** An iteration has been decided and has not yet started its turn or been dropped. */
	#iterationScheduled = false;
	/** The loop's own reset is changing the transcript. */
	#resetting = false;
	#conditionAbort: AbortController | undefined;

	/**
	 * @param session the session the loop prompts
	 * @param hooks how state changes, ends and dropped iterations reach the host
	 */
	constructor(session: RpcLoopSession, hooks: RpcLoopHooks) {
		this.#session = session;
		this.#hooks = hooks;
	}

	/** Whether loop mode is on, waiting, running or paused. */
	get enabled(): boolean {
		return this.#enabled;
	}

	/** The state reported in `get_state.loop` and `loop_updated`; `null` when off. */
	get state(): RpcLoopState | null {
		if (!this.#enabled) return null;
		return {
			state: this.#paused ? "paused" : this.#prompt !== undefined ? "running" : "waiting",
			...(this.#limit ? { limit: this.#limit } : {}),
			...(this.#condition ? { condition: this.#condition } : {}),
		};
	}

	/** True while an iteration will start a turn: settle reports treat the session as busy. */
	get iterationPending(): boolean {
		return this.#iterationScheduled;
	}

	/**
	 * Runs `/loop` with its raw arguments, as the TUI does, plus an `off` keyword.
	 *
	 * @param args the text after `/loop`
	 * @returns a refusal, or a status line and the prompt that starts the loop
	 */
	command(args: string): LoopCommandResult {
		// `off` ends the loop whatever its state; hosts need a command that never turns it on.
		if (args.trim().toLowerCase() === "off") {
			if (!this.#enabled) return { message: "Loop mode is off." };
			this.#disable();
			return { message: "Loop mode disabled." };
		}
		const parsed = parseLoopArgs(args);
		if (typeof parsed === "string") return { error: parsed };

		// On an active loop a prompt replaces the loop prompt, and a bare `/loop` ends it.
		// An inline prompt becomes the loop prompt through capturePrompt, once it reaches the agent.
		if (this.#enabled) {
			if (!parsed.prompt) {
				this.#disable();
				return { message: "Loop mode disabled." };
			}
			this.#waitForPrompt();
			return { prompt: parsed.prompt };
		}

		// Turn the loop on, waiting for its prompt.
		this.#enabled = true;
		this.#limit = createLoopLimitRuntime(parsed.limit);
		this.#condition = parsed.condition;
		this.#sessionId = this.#session.sessionManager.getSessionId();
		this.#waitForPrompt();
		return { message: "Loop mode enabled.", prompt: parsed.prompt };
	}

	/**
	 * Takes a host prompt as the loop prompt when the loop waits for one (just enabled, replaced or paused).
	 * A running loop keeps its prompt: the host prompt runs once, as typed input does in the TUI.
	 * Call only once the prompt reached the agent, never for one a local command handled.
	 *
	 * @param text the prompt text that reached the agent
	 */
	capturePrompt(text: string): void {
		if (this.#enabled && this.#prompt === undefined) this.#setPrompt(text);
	}

	/**
	 * Feed session events; schedules the next iteration at each yield.
	 *
	 * @param event a session event, observed before the settle reports read settlement
	 */
	observe(event: AgentSessionEvent): void {
		if (event.type !== "agent_end" || !this.#enabled || this.#prompt === undefined) return;
		// A provider failure is not a loop yield: re-sending would only add failing turns.
		const last = event.messages.findLast(message => message.role === "assistant");
		if (last?.stopReason === "error") {
			this.#pause();
			return;
		}
		this.#scheduleIteration();
	}

	/** The host aborted: pause, like Esc in the TUI. Called before the abort, so its `agent_end` schedules nothing. */
	stopForHostAbort(): void {
		this.#pause();
	}

	/** The transcript changed: a loop that did not change it itself ends. */
	checkSession(): void {
		if (!this.#enabled || this.#resetting) return;
		if (this.#session.sessionManager.getSessionId() !== this.#sessionId) {
			this.#disable({ level: "info", message: "Loop mode disabled: the session changed." });
		}
	}

	/** Stop for shutdown without reporting; output is closing. */
	dispose(): void {
		this.#enabled = false;
		this.#invalidate();
	}

	#emit(): void {
		this.#hooks.onUpdate(this.state);
	}

	#invalidate(): void {
		this.#generation++;
		this.#iterationScheduled = false;
		this.#conditionAbort?.abort();
		this.#conditionAbort = undefined;
	}

	/** Drop the loop prompt and wait for the next one that reaches the agent. */
	#waitForPrompt(): void {
		this.#prompt = undefined;
		this.#paused = false;
		this.#invalidate();
		this.#emit();
	}

	#setPrompt(prompt: string): void {
		this.#prompt = prompt;
		this.#paused = false;
		this.#sessionId = this.#session.sessionManager.getSessionId();
		this.#invalidate();
		this.#emit();
	}

	#pause(): void {
		if (!this.#enabled) return;
		this.#prompt = undefined;
		this.#paused = true;
		this.#invalidate();
		this.#emit();
	}

	#disable(notice?: { level: "info" | "warning"; message: string }): void {
		if (!this.#enabled) return;
		this.#enabled = false;
		this.#paused = false;
		this.#prompt = undefined;
		this.#limit = undefined;
		this.#condition = undefined;
		this.#sessionId = undefined;
		this.#invalidate();
		this.#emit();
		if (notice) this.#hooks.onNotice(notice.level, notice.message);
	}

	#busy(): boolean {
		const session = this.#session;
		return (
			session.isStreaming ||
			session.isRunActive ||
			session.hasAdmittedSubmission ||
			session.queuedMessageCount > 0 ||
			session.isSessionTransitioning ||
			session.isCompacting
		);
	}

	#scheduleIteration(): void {
		if (this.#iterationScheduled || !this.#enabled || this.#paused || this.#prompt === undefined) return;
		if (this.#session.isDisposed) return;
		this.#iterationScheduled = true;
		const generation = this.#generation;
		void this.#iterate(generation).catch(error => {
			logger.warn("RPC loop iteration failed", { error: String(error) });
			this.#drop(generation);
		});
	}

	#drop(generation: number): void {
		if (generation === this.#generation) this.#iterationScheduled = false;
		this.#hooks.onIterationDropped();
	}

	/** One iteration, with the TUI's order of checks: budget, condition, re-check, consume, between-iteration action. */
	async #iterate(generation: number): Promise<void> {
		const session = this.#session;
		const manager = session.sessionManager;
		const stale = (): boolean => generation !== this.#generation || session.isDisposed;

		// Wait for the yielding run to unwind fully.
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
		await session.waitForIdle();
		// A turn that started meanwhile ends with its own agent_end, which schedules again.
		if (stale() || this.#busy()) return this.#drop(generation);

		// An exhausted budget ends the loop before the condition runs one last time for nothing.
		if (isLoopLimitExhausted(this.#limit)) {
			this.#disable({ level: "info", message: LIMIT_REACHED });
			return this.#drop(generation);
		}

		// The `--while`/`--until` gate; a halt never burns an iteration.
		if (this.#condition) {
			const controller = new AbortController();
			this.#conditionAbort = controller;
			const sessionId = manager.getSessionId();
			const verdict = await evaluateLoopCondition(this.#condition, {
				cwd: manager.getCwd(),
				timeoutMs: cfgLoopConditionTimeoutMs.get(session.settings),
				signal: controller.signal,
				sessionId,
				sessionFile: manager.getSessionFile(),
				isSessionCurrent: () => manager.getSessionId() === sessionId,
			}).finally(() => {
				if (this.#conditionAbort === controller) this.#conditionAbort = undefined;
			});
			if (stale() || verdict.kind === "aborted") return this.#drop(generation);
			if (verdict.kind === "halt" || verdict.kind === "error") {
				this.#disable({ level: verdict.kind === "halt" ? "info" : "warning", message: verdict.message });
				return this.#drop(generation);
			}
		}
		// The gate awaited a child process: a turn may have started meanwhile.
		if (this.#busy()) return this.#drop(generation);

		// Count the iteration.
		if (!consumeLoopLimitIteration(this.#limit)) {
			this.#disable({ level: "info", message: LIMIT_REACHED });
			return this.#drop(generation);
		}
		this.#emit();

		// The configured between-iteration action; the prompt is re-sent after a failed one, as in the TUI.
		const mode = cfgLoopMode.get(session.settings);
		if (mode === "compact") {
			try {
				await session.compact();
			} catch (error) {
				if (!(error instanceof ManualCompactionNoOpError)) {
					const reason = error instanceof Error ? error.message : String(error);
					this.#hooks.onNotice("warning", `Loop compaction failed: ${reason}`);
				}
			}
		} else if (mode === "reset") {
			this.#resetting = true;
			try {
				if (await this.#hooks.resetSession()) this.#sessionId = manager.getSessionId();
			} finally {
				this.#resetting = false;
			}
		}
		if (stale()) return this.#drop(generation);
		if (isLoopDurationExpired(this.#limit)) {
			this.#disable({ level: "info", message: "Loop time limit reached. Loop mode disabled." });
			return this.#drop(generation);
		}

		// Admit the turn; `prompt` counts it as admitted synchronously, so settle reports see it from here on.
		this.#iterationScheduled = false;
		session.prompt(this.#prompt!).then(
			dispatched => {
				if (!dispatched) this.#hooks.onIterationDropped();
			},
			error => {
				logger.warn("RPC loop prompt failed", { error: String(error) });
				this.#hooks.onIterationDropped();
			},
		);
	}
}
