import { afterEach, expect, it, vi } from "bun:test";
import http2 from "node:http2";
import * as net from "node:net";
import * as proxy from "@oh-my-pi/pi-ai/utils/proxy";
import {
	AgentServerMessageSchema,
	ConversationStateStructureSchema,
	ConversationTokenDetailsSchema,
	InteractionUpdateSchema,
	StepCompletedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { cursorConnectFrame, cursorTextFrame, cursorTurnEndedFrame, startCursorRunSse } from "./helpers/uai7";

// HTTP/2 sessions are pointed at a server that drops the ClientHello; RunSSE still reaches the model.
async function interceptHttp2() {
	let connections = 0;
	const dropper = net.createServer(socket => {
		connections++;
		// Close only once the ClientHello arrives: closing on accept can reset the
		// socket before the client writes, which surfaces as a bare `read ECONNRESET`.
		socket.once("data", () => socket.destroy());
	});
	const listening = Promise.withResolvers<void>();
	dropper.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = dropper.address();
	if (!address || typeof address === "string") throw new Error("expected the dropper to bind a tcp port");
	const realConnect = http2.connect;
	vi.spyOn(http2, "connect").mockImplementation(((_authority: string, ...rest: unknown[]) =>
		Reflect.apply(realConnect, http2, [`https://127.0.0.1:${address.port}`, ...rest])) as typeof http2.connect);
	return {
		get connections() {
			return connections;
		},
		close: () => dropper.close(),
	};
}

// A CONNECT proxy that accepts the tunnel, then drops the ClientHello; only the HTTP/2 path uses it.
async function interceptProxiedHttp2() {
	let tunnels = 0;
	const dropper = net.createServer(socket => {
		let request = "";
		const onData = (chunk: Buffer) => {
			request += chunk.toString("latin1");
			if (!request.includes("\r\n\r\n")) return;
			socket.off("data", onData);
			tunnels++;
			socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
			socket.once("data", () => socket.destroy());
		};
		socket.on("data", onData);
	});
	const listening = Promise.withResolvers<void>();
	dropper.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = dropper.address();
	if (!address || typeof address === "string") throw new Error("expected the dropper to bind a tcp port");
	vi.spyOn(proxy, "getProxyForUrl").mockReturnValue(`http://127.0.0.1:${address.port}`);
	return {
		get tunnels() {
			return tunnels;
		},
		close: () => dropper.close(),
	};
}

const SETTLE_TIMEOUT_MS = 5_000;

afterEach(() => {
	vi.restoreAllMocks();
});

it(
	"falls back to RunSSE behind a proxy that drops HTTP/2, and starts the next ten minutes of turns there",
	async () => {
		const realNow = performance.now.bind(performance);
		let skew = 0;
		vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
		const runSse = startCursorRunSse();
		const proxy = await interceptHttp2();
		try {
			expect((await runSse.turn().result()).stopReason).toBe("stop");
			const dropped = proxy.connections;
			expect(dropped).toBeGreaterThan(0);

			expect((await runSse.turn().result()).stopReason).toBe("stop");
			expect(proxy.connections).toBe(dropped);

			skew += 10 * 60_000 + 1;
			expect((await runSse.turn().result()).stopReason).toBe("stop");
			expect(proxy.connections).toBeGreaterThan(dropped);
			expect(runSse.runSseOpens).toBe(3);
		} finally {
			proxy.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);

it(
	"keeps trying HTTP/2 on the next turn when the RunSSE fallback after a TLS reset fails",
	async () => {
		const runSse = startCursorRunSse({ runSseStatus: 403 });
		const proxy = await interceptHttp2();
		try {
			expect((await runSse.turn().result()).stopReason).toBe("error");
			const dropped = proxy.connections;
			expect(dropped).toBeGreaterThan(0);
			expect(runSse.runSseOpens).toBeGreaterThan(0);

			expect((await runSse.turn().result()).stopReason).toBe("error");
			expect(proxy.connections).toBeGreaterThan(dropped);
		} finally {
			proxy.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);

it(
	"falls back to RunSSE when the explicit proxy's tunnel drops the HTTP/2 handshake",
	async () => {
		const runSse = startCursorRunSse();
		const proxied = await interceptProxiedHttp2();
		try {
			const result = await runSse.turn().result();

			expect(result.stopReason).toBe("stop");
			expect(proxied.tunnels).toBeGreaterThan(0);
			expect(runSse.runSseOpens).toBe(1);
		} finally {
			proxied.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);

// HTTP/2 sessions are pointed at a local cleartext HTTP/2 server that resets each stream with an HTTP/2 error code.
async function interceptHttp2WithReset(
	options: {
		beforeReset?: (stream: http2.ServerHttp2Stream, streamNumber: number) => void;
		rstCode?: number;
		delayMs?: number;
	} = {},
) {
	const rstCode = options.rstCode ?? http2.constants.NGHTTP2_INTERNAL_ERROR;
	const delayMs = options.delayMs ?? 0;
	let streams = 0;
	const sessions = new Set<http2.Http2Session>();
	const timers = new Set<NodeJS.Timeout>();
	const server = http2.createServer();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	server.on("stream", (stream: http2.ServerHttp2Stream) => {
		const streamNumber = ++streams;
		stream.on("error", () => {});
		stream.once("data", () => {
			options.beforeReset?.(stream, streamNumber);
			const closeStream = () => {
				if (!stream.closed && !stream.destroyed) stream.close(rstCode);
			};
			if (delayMs > 0) {
				const timer = setTimeout(() => {
					timers.delete(timer);
					closeStream();
				}, delayMs);
				timers.add(timer);
			} else {
				closeStream();
			}
		});
	});
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected the HTTP/2 reset server to bind a tcp port");
	const realConnect = http2.connect;
	vi.spyOn(http2, "connect").mockImplementation(((_authority: string, ...rest: unknown[]) =>
		Reflect.apply(realConnect, http2, [`http://127.0.0.1:${address.port}`, ...rest])) as typeof http2.connect);
	return {
		get streams() {
			return streams;
		},
		close: () => {
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
			for (const session of sessions) session.destroy();
			server.close();
		},
	};
}

function stepCompletedFrame(): Buffer {
	return cursorConnectFrame(
		toBinary(
			AgentServerMessageSchema,
			create(AgentServerMessageSchema, {
				message: {
					case: "interactionUpdate",
					value: create(InteractionUpdateSchema, {
						message: {
							case: "stepCompleted",
							value: create(StepCompletedUpdateSchema, { stepId: 0n, stepDurationMs: 1n }),
						},
					}),
				},
			}),
		),
	);
}

function checkpointFrame(): Buffer {
	return cursorConnectFrame(
		toBinary(
			AgentServerMessageSchema,
			create(AgentServerMessageSchema, {
				message: {
					case: "conversationCheckpointUpdate",
					value: create(ConversationStateStructureSchema, {
						rootPromptMessagesJson: [Uint8Array.of(0xc0, 0xff, 0xee, 1)],
						turns: [Uint8Array.of(0xc0, 0xff, 0xee, 2)],
						tokenDetails: create(ConversationTokenDetailsSchema, { usedTokens: 42 }),
					}),
				},
			}),
		),
	);
}

it(
	"falls back to RunSSE on NGHTTP2_INTERNAL_ERROR before progress, and remembers it for ten minutes",
	async () => {
		const realNow = performance.now.bind(performance);
		let skew = 0;
		vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
		const runSse = startCursorRunSse();
		const resetter = await interceptHttp2WithReset();
		try {
			expect((await runSse.turn().result()).stopReason).toBe("stop");
			expect(resetter.streams).toBe(1);
			expect(runSse.runSseOpens).toBe(1);

			expect((await runSse.turn().result()).stopReason).toBe("stop");
			expect(resetter.streams).toBe(1);
			expect(runSse.runSseOpens).toBe(2);

			skew += 10 * 60_000 + 1;
			expect((await runSse.turn().result()).stopReason).toBe("stop");
			expect(resetter.streams).toBe(2);
			expect(runSse.runSseOpens).toBe(3);
		} finally {
			resetter.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);

it(
	"does not fall back to RunSSE on NGHTTP2_INTERNAL_ERROR when transport is explicitly http2",
	async () => {
		const runSse = startCursorRunSse();
		const resetter = await interceptHttp2WithReset();
		try {
			const result = await runSse.turn({ transport: "http2" }).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("NGHTTP2_INTERNAL_ERROR");
			expect(runSse.runSseOpens).toBe(0);
		} finally {
			resetter.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);

it(
	"probes RunSSE on the next turn after an uncheckpointed mid-turn NGHTTP2_INTERNAL_ERROR and remembers it once RunSSE succeeds",
	async () => {
		const runSse = startCursorRunSse();
		const resetter = await interceptHttp2WithReset({
			beforeReset: stream => {
				stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
				stream.write(cursorTextFrame("partial"));
			},
		});
		try {
			const first = await runSse.turn().result();
			expect(first.stopReason).toBe("error");
			expect(first.errorMessage).toContain("NGHTTP2_INTERNAL_ERROR");
			expect(resetter.streams).toBe(1);
			expect(runSse.runSseOpens).toBe(0);

			const second = await runSse.turn().result();
			expect(second.stopReason).toBe("stop");
			expect(resetter.streams).toBe(1);
			expect(runSse.runSseOpens).toBe(1);

			const third = await runSse.turn().result();
			expect(third.stopReason).toBe("stop");
			expect(resetter.streams).toBe(1);
			expect(runSse.runSseOpens).toBe(2);
		} finally {
			resetter.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);

it(
	"keeps trying HTTP/2 after a mid-turn NGHTTP2_INTERNAL_ERROR when RunSSE is refused",
	async () => {
		const runSse = startCursorRunSse({ runSseStatus: 403 });
		const resetter = await interceptHttp2WithReset({
			beforeReset: stream => {
				stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
				stream.write(cursorTextFrame("partial"));
			},
		});
		try {
			const first = await runSse.turn().result();
			expect(first.stopReason).toBe("error");
			expect(first.errorMessage).toContain("NGHTTP2_INTERNAL_ERROR");
			expect(resetter.streams).toBe(1);
			expect(runSse.runSseOpens).toBe(0);

			// Turn 2 probes RunSSE (403), falls back to HTTP/2, and never pins RunSSE.
			const second = await runSse.turn().result();
			expect(second.stopReason).toBe("error");
			expect(second.errorMessage).toContain("NGHTTP2_INTERNAL_ERROR");
			expect(runSse.runSseOpens).toBe(1);
			expect(resetter.streams).toBe(2);

			// Turn 3 goes straight back to HTTP/2.
			const third = await runSse.turn().result();
			expect(third.stopReason).toBe("error");
			expect(third.errorMessage).toContain("NGHTTP2_INTERNAL_ERROR");
			expect(resetter.streams).toBe(3);
			expect(runSse.runSseOpens).toBe(1);
		} finally {
			resetter.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);

it(
	"resumes a checkpointed turn over RunSSE after a mid-turn NGHTTP2_INTERNAL_ERROR",
	async () => {
		const runSse = startCursorRunSse();
		const resetter = await interceptHttp2WithReset({
			beforeReset: stream => {
				stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
				stream.write(Buffer.concat([cursorTextFrame("before "), checkpointFrame()]));
			},
		});
		try {
			const result = await runSse.turn().result();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "before http1 ok" })]);
			expect(resetter.streams).toBe(1);
			expect(runSse.runSseOpens).toBe(1);
		} finally {
			resetter.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);

it.each([
	{
		label: "delayed INTERNAL_ERROR after stepCompleted",
		frames: () => Buffer.concat([cursorTextFrame("done"), stepCompletedFrame()]),
		rstCode: http2.constants.NGHTTP2_INTERNAL_ERROR,
		delayMs: 30,
	},
	{
		label: "delayed INTERNAL_ERROR after stepCompleted + checkpoint",
		frames: () => Buffer.concat([cursorTextFrame("done"), stepCompletedFrame(), checkpointFrame()]),
		rstCode: http2.constants.NGHTTP2_INTERNAL_ERROR,
		delayMs: 30,
	},
	{
		label: "delayed INTERNAL_ERROR after turnEnded",
		frames: () => Buffer.concat([cursorTextFrame("done"), cursorTurnEndedFrame()]),
		rstCode: http2.constants.NGHTTP2_INTERNAL_ERROR,
		delayMs: 30,
	},
	{
		label: "delayed ENHANCE_YOUR_CALM after stepCompleted",
		frames: () => Buffer.concat([cursorTextFrame("done"), stepCompletedFrame()]),
		rstCode: http2.constants.NGHTTP2_ENHANCE_YOUR_CALM,
		delayMs: 30,
	},
	{
		label: "delayed ENHANCE_YOUR_CALM after turnEnded",
		frames: () => Buffer.concat([cursorTextFrame("done"), cursorTurnEndedFrame()]),
		rstCode: http2.constants.NGHTTP2_ENHANCE_YOUR_CALM,
		delayMs: 30,
	},
	{
		label: "immediate INTERNAL_ERROR after stepCompleted",
		frames: () => Buffer.concat([cursorTextFrame("done"), stepCompletedFrame()]),
		rstCode: http2.constants.NGHTTP2_INTERNAL_ERROR,
		delayMs: 0,
	},
	{
		label: "immediate INTERNAL_ERROR after turnEnded",
		frames: () => Buffer.concat([cursorTextFrame("done"), cursorTurnEndedFrame()]),
		rstCode: http2.constants.NGHTTP2_INTERNAL_ERROR,
		delayMs: 0,
	},
])(
	"completes a finished turn despite an HTTP/2 reset ($label)",
	async ({ frames, rstCode, delayMs }) => {
		const runSse = startCursorRunSse();
		const resetter = await interceptHttp2WithReset({
			rstCode,
			delayMs,
			beforeReset: stream => {
				stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
				stream.write(frames());
			},
		});
		try {
			const result = await runSse.turn().result();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "done" })]);
			expect(resetter.streams).toBe(1);
			expect(runSse.runSseOpens).toBe(0);
		} finally {
			resetter.close();
			runSse.stop();
		}
	},
	SETTLE_TIMEOUT_MS,
);
