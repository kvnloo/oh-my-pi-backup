/** Audio and video a client sends with a prompt, fitted to the model that will read them. */
import type { AudioContent, Model, VideoDataContent } from "@oh-my-pi/pi-ai";
import { sendsAudioInputOnWire, sendsVideoInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { isGeminiFilesUploadEnabled } from "../blob-broker/settings";
import type { Settings } from "../config/settings";
import { encodePcm16Wav } from "../stt/wav";
import { AudioError, audioInputTargetForModel, prepareAudioBytes } from "../utils/audio";
import { canonicalAudioMime } from "../utils/audio-preview";
import {
	formatByteSize,
	isDirectNativeVideoMime,
	MediaSizeLimitError,
	mediaCeilingBytesForModel,
	VideoError,
} from "../utils/video";
import type { PromptClips } from "./agent-session-types";

export interface FittedClips {
	readonly audios: AudioContent[];
	readonly videos: VideoDataContent[];
	/** A line for each clip left out, saying why; the prompt carries it in the clip's place. */
	readonly omitted: string[];
}

interface UploadOptions {
	readonly allowGeminiFilesUpload: boolean;
}

/** `clip` with the fields later code relies on: the Rust and Go clients may leave out `type`, `data` and `mimeType`. */
function complete<T extends AudioContent | VideoDataContent>(clip: T, type: T["type"]): T {
	return { ...clip, type, data: clip.data ?? "", mimeType: clip.mimeType ?? "" };
}

/** A clip the client named by URL or provider file: there are no bytes to check or convert. */
function isReference(clip: AudioContent | VideoDataContent): boolean {
	return !clip.data && Boolean(clip.url || clip.providerFile);
}

async function fitAudio(
	audio: AudioContent,
	model: Model,
	options: UploadOptions,
	signal: AbortSignal | undefined,
): Promise<AudioContent> {
	if (!sendsAudioInputOnWire(model)) throw new AudioError(`${model.name} does not take audio input`);
	if (isReference(audio)) return audio;
	let bytes: Uint8Array = Buffer.from(audio.data, "base64");
	if (bytes.byteLength === 0) throw new AudioError("the clip is empty");
	let mimeType = canonicalAudioMime(audio.mimeType);
	if (mimeType === "audio/pcm") {
		// Headerless samples do not say how to read them; as a WAV file, ffmpeg and every model can.
		const samples = new Int16Array(bytes.byteLength >> 1);
		new Uint8Array(samples.buffer).set(bytes.subarray(0, samples.byteLength));
		bytes = encodePcm16Wav([samples], audio.format?.sampleRate);
		mimeType = "audio/wav";
	}
	const target = audioInputTargetForModel(model, options);
	const { audio: fitted } = await prepareAudioBytes(bytes, mimeType, { target, signal });
	const durationSeconds = fitted.durationSeconds ?? audio.durationSeconds;
	return { ...fitted, ...(durationSeconds !== undefined ? { durationSeconds } : {}) };
}

function fitVideo(video: VideoDataContent, model: Model, options: UploadOptions): VideoDataContent {
	if (!sendsVideoInputOnWire(model)) throw new VideoError(`${model.name} does not take video input`);
	if (isReference(video)) return video;
	const mimeType = video.mimeType.split(";", 1)[0]!.trim().toLowerCase();
	if (!isDirectNativeVideoMime(mimeType))
		throw new VideoError(`${mimeType || "its type"} is not MP4, WebM or QuickTime`);
	const size = Buffer.byteLength(video.data, "base64");
	if (size === 0) throw new VideoError("the clip is empty");
	const ceiling = mediaCeilingBytesForModel(model, options);
	if (size > ceiling) {
		throw new MediaSizeLimitError(
			`${formatByteSize(size)} is over the ${formatByteSize(ceiling)} ${model.name} takes in one video`,
		);
	}
	return { ...video, mimeType };
}

/**
 * Fits the clips a client sent (RPC, ACP) to `session`'s model as `read` fits a file: audio is converted to a format,
 * length and size its wire takes, and a clip it cannot take is left out with a line saying why. Attachments made in
 * the TUI are prepared from their files when they are attached instead.
 */
export async function fitPromptClips(
	session: {
		readonly model: Model | undefined;
		readonly settings: Settings;
		readonly startupModelRebind?: Promise<void> | undefined;
	},
	clips: PromptClips,
	signal?: AbortSignal,
): Promise<FittedClips> {
	// Until discovery settles, the model may not list the audio or video it takes.
	if (session.startupModelRebind) await untilAborted(signal, session.startupModelRebind);
	const { model, settings } = session;
	const audios = (clips.audios ?? []).map(clip => complete(clip, "audio"));
	const videos = (clips.videos ?? []).map(clip => complete(clip, "video_data"));
	// Without a model the prompt is refused whole, and the client keeps its clips.
	if (!model) return { audios, videos, omitted: [] };
	const options: UploadOptions = { allowGeminiFilesUpload: isGeminiFilesUploadEnabled(settings) };
	const fitted: FittedClips = { audios: [], videos: [], omitted: [] };
	const omit = (kind: "audio" | "video", error: unknown): void => {
		signal?.throwIfAborted();
		const refused =
			error instanceof AudioError || error instanceof VideoError || error instanceof MediaSizeLimitError;
		if (!refused) throw error;
		fitted.omitted.push(`[${kind} omitted: ${error.message}]`);
	};
	for (const audio of audios) {
		try {
			fitted.audios.push(await fitAudio(audio, model, options, signal));
		} catch (error) {
			omit("audio", error);
		}
	}
	for (const video of videos) {
		try {
			fitted.videos.push(fitVideo(video, model, options));
		} catch (error) {
			omit("video", error);
		}
	}
	return fitted;
}
