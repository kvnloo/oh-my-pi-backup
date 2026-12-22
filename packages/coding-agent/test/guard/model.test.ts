/** The requests behind one review: which one answers when a provider is slow, hangs or fails. */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createGuardModel } from "@oh-my-pi/pi-coding-agent/guard/model";

registerMockApi();

const HANGS = 60_000;

/** A guard whose reviewer gives `responses` in order. It asks a second time after 20 ms. */
async function reviewer(responses: MockHandler[], timeoutMs = 120) {
	const model = createMockModel({ responses });
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime(model.provider, "test-key");
	const registry = new ModelRegistry(auth, "/nonexistent/guard-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
	const settings = Settings.isolated({
		modelRoles: { guard: `${model.provider}/${model.id}` },
		"guard.timeoutMs": timeoutMs,
	});
	const guard = createGuardModel({
		settings,
		registry,
		sessionModel: () => undefined,
		sessionId: () => "session",
		usageLedger: () => undefined,
	});
	return {
		model,
		ask: (signal = new AbortController().signal) =>
			guard.complete({ system: "Judge.", context: "An action." }, signal),
	};
}

describe("guard model", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends one request when the reviewer answers in time", async () => {
		const { model, ask } = await reviewer([{ content: ["first"] }]);

		expect((await ask()).text).toBe("first");
		expect(model.calls).toHaveLength(1);
	});

	it("answers from a second request, on another session, when the first hangs", async () => {
		const { model, ask } = await reviewer([{ content: ["first"], delayMs: HANGS }, { content: ["second"] }]);

		expect((await ask()).text).toBe("second");
		const [first, second] = model.calls.map(call => call.options);
		expect(first?.sessionId).toBe("session");
		expect(second?.sessionId).not.toBe("session");
		expect(first?.signal?.aborted).toBe(true);
	});

	it("still takes the first answer when it arrives before the second", async () => {
		const { model, ask } = await reviewer([
			{ content: ["first"], delayMs: 60 },
			{ content: ["second"], delayMs: HANGS },
		]);

		expect((await ask()).text).toBe("first");
		expect(model.calls[1]?.options?.signal?.aborted).toBe(true);
	});

	it("waits for the second answer when the first request fails late", async () => {
		const { ask } = await reviewer([
			{ throw: "400 bad request", delayMs: 40 },
			{ content: ["second"], delayMs: 60 },
		]);

		expect((await ask()).text).toBe("second");
	});

	it.each(["guard", "judge", "actor"] as const)("uses the %s provider's own review connection", async role => {
		const actor = createMockModel({ provider: "test-actor", responses: [{ content: ["actor"] }] });
		const judge = createMockModel({ provider: "test-judge", responses: [{ content: ["judge"] }] });
		const reviewer = createMockModel({ provider: "test-guard", responses: [{ content: ["guard"] }] });
		const expected = { guard: reviewer, judge, actor }[role];
		const auth = await AuthStorage.create(":memory:");
		try {
			for (const { provider } of [actor, judge, reviewer]) auth.keys.setRuntime(provider, `${provider}-key`);
			const registry = new ModelRegistry(auth, "/nonexistent/guard-models.yml");
			vi.spyOn(registry, "getAvailable").mockReturnValue([actor, judge, reviewer]);
			const settings = Settings.isolated({
				modelRoles: {
					...(role === "guard" && { guard: `${reviewer.provider}/${reviewer.id}` }),
					...(role !== "actor" && { judge: `${judge.provider}/${judge.id}` }),
				},
			});
			const model = createGuardModel({
				settings,
				registry,
				sessionModel: () => actor,
				sessionId: () => "actor-session",
				usageLedger: () => undefined,
				metadataResolver: provider => ({ provider }),
			});
			const request = { system: "Judge the action.", context: "The planned action." };

			await expect(model.complete(request, new AbortController().signal)).resolves.toEqual({
				text: role,
				model: `${expected.provider}/${expected.id}`,
			});
			expect(expected.calls[0]?.options).toMatchObject({
				apiKey: `${expected.provider}-key`,
				sessionId: "actor-session",
				metadata: { provider: expected.provider },
				preferWebsockets: false,
			});
			expect(expected.calls[0]?.context.systemPrompt).toEqual([request.system]);
		} finally {
			auth.close();
		}
	});

	it("recovers from a transient provider error before returning the review", async () => {
		const { model, ask } = await reviewer(
			[{ stopReason: "error", errorMessage: "503 Service Unavailable" }, { content: ["recovered"] }],
			60_000,
		);

		expect((await ask()).text).toBe("recovered");
		expect(model.calls.map(call => call.options?.sessionId)).toEqual(["session", "session"]);
	});

	it("cancels both unanswered reviewer requests without starting another", async () => {
		const second = Promise.withResolvers<void>();
		const release = Promise.withResolvers<{ content: string[] }>();
		const cancel = new AbortController();
		const { model, ask } = await reviewer([
			() => release.promise,
			() => {
				second.resolve();
				return release.promise;
			},
		]);
		const reply = ask(cancel.signal);
		void reply.catch(() => {});
		await second.promise;
		try {
			cancel.abort(new Error("review cancelled"));

			expect(model.calls.map(call => call.options?.signal?.aborted)).toEqual([true, true]);
		} finally {
			release.resolve({ content: ["late answer"] });
		}
		await expect(reply).rejects.toThrow("review cancelled");
		expect(model.calls).toHaveLength(2);
	});

	it("reports the provider's error when both requests fail", async () => {
		const { ask } = await reviewer([
			{ throw: "400 first failure", delayMs: 40 },
			{ throw: "400 second failure", delayMs: 40 },
		]);

		await expect(ask()).rejects.toThrow("400 first failure");
	});
});
