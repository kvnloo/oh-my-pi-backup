import { expect, test } from "bun:test";
import { resolveCascade } from "../src/compat/cascade";

function llamaCppTarget(model: string, revision: string) {
	return {
		provider: "llama.cpp",
		api: "openai-completions",
		class: "qwen",
		family: "qwen",
		model,
		revision,
		reasoning: true,
	};
}

test("llama.cpp qwen4 keeps off reachable: no mandatory-effort clamp, kwargs disable dialect", () => {
	// #23180: Qwen4 templates accept `enable_thinking: false` and list `off` as a
	// valid effort, and llama-server ignores the top-level `enable_thinking` the
	// `qwen` dialect sends — only the chat-template kwargs copy reaches the model.
	const axes = resolveCascade(llamaCppTarget("qwen4-35b-a3b", "4.0"));
	expect(axes.thinking.requiresEffort).toBe(false);
	expect(axes.thinking.efforts).toEqual(["low", "high", "xhigh"]);
	expect(axes.wire.thinkingFormat).toBe("qwen-chat-template");
});

test("llama.cpp qwen pre-4 keeps the 3.8 mandatory-effort contract", () => {
	const axes = resolveCascade(llamaCppTarget("qwen3.9-32b", "3.9"));
	expect(axes.thinking.requiresEffort).toBe(true);
	expect(axes.thinking.efforts).toEqual(["low", "medium", "xhigh"]);
	expect(axes.wire.thinkingFormat).toBe("qwen");
});

test("llama.cpp qwen base class contract is unchanged", () => {
	const axes = resolveCascade(llamaCppTarget("qwen3-32b", "3"));
	expect(axes.thinking.efforts).toEqual(["high"]);
	expect(axes.wire.thinkingFormat).toBe("qwen");
});
