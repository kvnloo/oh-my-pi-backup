import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AudioError,
	formatAudioDetails,
	MAX_AUDIO_DURATION_SEC,
	prepareAudioContent,
	probeAudio,
} from "@oh-my-pi/pi-coding-agent/utils/audio";

/** Silent PCM WAV. */
function createWav(seconds: number, sampleRate: number, bitsPerSample: 8 | 16): Buffer {
	const blockAlign = bitsPerSample / 8;
	const dataSize = seconds * sampleRate * blockAlign;
	const wav = Buffer.alloc(44 + dataSize, bitsPerSample === 8 ? 0x80 : 0);
	wav.write("RIFF", 0, "latin1");
	wav.writeUInt32LE(36 + dataSize, 4);
	wav.write("WAVEfmt ", 8, "latin1");
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20); // PCM
	wav.writeUInt16LE(1, 22); // mono
	wav.writeUInt32LE(sampleRate, 24);
	wav.writeUInt32LE(sampleRate * blockAlign, 28);
	wav.writeUInt16LE(blockAlign, 32);
	wav.writeUInt16LE(bitsPerSample, 34);
	wav.write("data", 36, "latin1");
	wav.writeUInt32LE(dataSize, 40);
	return wav;
}

/** MPEG-1 Layer III frames of 24 ms (48 kHz, 32 kbit/s, mono) without a Xing header, so nothing declares the length. */
function createMp3(seconds: number): Buffer {
	const frame = Buffer.alloc(96);
	frame.set([0xff, 0xfb, 0x14, 0xc0]);
	return Buffer.concat(Array.from({ length: Math.round(seconds / 0.024) }, () => frame));
}

// No FFmpeg needed: these must hold on machines that don't have it.
describe("audio metadata", () => {
	let dir: string;

	beforeAll(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-audio-metadata-"));
	});

	afterAll(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function write(name: string, content: Buffer | string): Promise<string> {
		const file = path.join(dir, name);
		await Bun.write(file, content);
		return file;
	}

	test("attaches a WAV with its duration and stream details", async () => {
		const file = await write("short.wav", createWav(3, 8000, 16));
		const { audio, meta } = await prepareAudioContent(file);
		expect(audio.durationSeconds).toBeCloseTo(3, 2);
		expect(formatAudioDetails("short.wav", meta, 48_044, audio.mimeType)).toBe(
			"short.wav (audio/wav, 3s, pcm_s16le, 8 kHz, mono, 46.9 KiB)",
		);
	});

	test("measures an MP3 that does not declare its length and keeps the short codec name", async () => {
		const meta = await probeAudio(await write("short.mp3", createMp3(6)));
		expect(meta.durationSec).toBeCloseTo(6, 1);
		expect(meta.audioCodec).toBe("mp3");
	});

	test.each([
		["long.mp3", () => createMp3(MAX_AUDIO_DURATION_SEC + 60)],
		["long.wav", () => createWav(MAX_AUDIO_DURATION_SEC + 60, 1000, 8)],
	])("refuses %s over the duration limit", async (name, create) => {
		const file = await write(name, create());
		await expect(prepareAudioContent(file)).rejects.toThrow(/is 21m 0s, exceeding the 20m 0s limit/);
	});

	// The parser throws on the M4A, but returns an empty result for the MP3.
	test.each(["text.mp3", "text.m4a"])("refuses %s that holds no audio", async name => {
		const file = await write(name, "this is not audio");
		const result = prepareAudioContent(file);
		await expect(result).rejects.toBeInstanceOf(AudioError);
		await expect(result).rejects.toThrow(`Could not probe audio '${name}'`);
	});

	test("stops when aborted while reading", async () => {
		const file = await write("abort.mp3", createMp3(60));
		const controller = new AbortController();
		const result = probeAudio(file, controller.signal);
		controller.abort();
		await expect(result).rejects.toBeInstanceOf(AudioError);
		await expect(result).rejects.toThrow("Audio operation aborted.");
	});
});
