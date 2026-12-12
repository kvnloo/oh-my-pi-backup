import type { Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { errorMessage } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { Shape } from "@oh-my-pi/snapcompact";
import type { Settings } from "../config/settings";
import { isOfficialGeminiModel } from "../utils/gemini-endpoint";
import type * as ContextImages from "./context-images";
import type { ProviderFileCredentialResolver } from "./provider-file-credential";
import type * as ProviderFileTypes from "./provider-file-types";
import type { ProviderFileCache } from "./provider-file-types";
import type * as ProviderFiles from "./provider-files";
import type { ProviderFileManager } from "./provider-files";
import type * as Broker from "./service";
import type { ImageUrlService, SnapcompactFrameSink } from "./service";
import {
	cfgImagesUrls,
	cfgImagesUrlsEnabled,
	cfgMediaGeminiFilesAutoUpload,
	isGeminiFilesUploadEnabled,
} from "./settings";

/**
 * Settings-bound {@link ImageUrlService} holder. Consult {@link current} per
 * request: any `images.urls.*` change stops the old service and builds a new
 * one (or none when disabled). Call {@link dispose} when the session ends.
 */
export class LiveImageUrlService implements SnapcompactFrameSink {
	#settings: Settings;
	#projectDir: () => string;
	#resolveCredential: ProviderFileCredentialResolver;
	#onUploadFailed: ((message: string) => void) | undefined;
	#current: ImageUrlService | undefined;
	#geminiLargeMedia: ProviderFileManager | undefined;
	#sharedProviderFileCache: { path: string; cache: ProviderFileCache } | undefined;
	#generation = 0;
	#unwatchImages: () => void;
	#unwatchMediaAutoUpload: () => void;

	/** `onUploadFailed` tells the user about audio or video left out of a request because its upload failed. */
	constructor(
		settings: Settings,
		projectDir: () => string,
		resolveCredential: ProviderFileCredentialResolver,
		onUploadFailed?: (message: string) => void,
	) {
		this.#settings = settings;
		this.#projectDir = projectDir;
		this.#resolveCredential = resolveCredential;
		this.#onUploadFailed = onUploadFailed;
		this.#current = this.#build();
		this.#unwatchImages = cfgImagesUrls.listen(settings, () => this.#rebuild());
		this.#unwatchMediaAutoUpload = cfgMediaGeminiFilesAutoUpload.listen(settings, () => {
			this.#geminiLargeMedia = undefined;
		});
	}

	/** Service for the next request; `undefined` when image URLs are disabled. */
	get current(): ImageUrlService | undefined {
		return this.#current;
	}

	/** Bumped on every rebuild: frames minted by a replaced service no longer resolve. */
	get generation(): number {
		return this.#generation;
	}

	/** Lazy snapcompact frames from the current service; `null` (render eagerly) while disabled. */
	async framesFor(text: string, shape: Shape, maxFrames?: number): Promise<ImageContent[] | null> {
		const service = this.#current;
		return service ? service.frameSink.framesFor(text, shape, maxFrames) : null;
	}

	/** Decorate `context` through the current service; identity when disabled. See the service for `sentFormEpoch`. */
	async decorateContext(
		context: Context,
		model: Model,
		sentFormEpoch?: number,
		onSentFormsMoved?: () => number,
		signal?: AbortSignal,
	): Promise<Context> {
		const service = this.#current;
		let decorated = service
			? await service.decorateContext(context, model, sentFormEpoch, onSentFormsMoved, signal)
			: context;
		if (isOfficialGeminiModel(model) && cfgMediaGeminiFilesAutoUpload.get(this.#settings)) {
			// Provider-file clients load only once Gemini large-media upload is enabled and in use.
			const { selectGeminiOverflowBlocks }: typeof ProviderFiles = require("./provider-files");
			const overflowBlocks = selectGeminiOverflowBlocks(decorated, model);
			if (overflowBlocks) {
				this.#geminiLargeMedia ??= this.#buildGeminiLargeMedia();
				decorated = await this.#geminiLargeMedia.decorateContext(decorated, model, {
					onlyBlocks: overflowBlocks,
					onlyTypes: ["audio", "video_data"],
					signal,
				});
			}
		}
		if (isOfficialGeminiModel(model) && isGeminiFilesUploadEnabled(this.#settings)) {
			decorated = this.#omitFailedUploads(decorated, model);
		}
		return decorated;
	}

	/**
	 * Replaces audio and video that neither uploaded nor fits inline with a note saying so. The byte clamp would drop
	 * it too, but asks the model to read the file again, which only repeats the failure.
	 */
	#omitFailedUploads(context: Context, model: Model): Context {
		const { failedMediaUpload, selectGeminiOverflowBlocks }: typeof ProviderFiles = require("./provider-files");
		const overflow = selectGeminiOverflowBlocks(context, model);
		if (!overflow) return context;
		const { mapContextMedia }: typeof ContextImages = require("./context-images");
		return mapContextMedia(context, block => {
			const failure = overflow.has(block) ? failedMediaUpload(block) : undefined;
			if (!failure) return block;
			const kind = block.type === "audio" ? "audio" : "video";
			const reason = failure.message.slice(0, 200);
			if (!failure.reported) {
				failure.reported = true;
				this.#onUploadFailed?.(`Left ${kind} out of the request: uploading it to Gemini failed (${reason}).`);
			}
			return {
				type: "text",
				text: `[${kind} omitted: it is too large to send inline and uploading it to Gemini failed (${reason}). Reading it again will not help for a few minutes; read a shorter :start-end clip instead]`,
			};
		});
	}

	/**
	 * Invalidate cached Gemini large-media handles when a provider rejects a file reference,
	 * delegating URL fallback/inline restoration to the active {@link ImageUrlService} when enabled. Audio and video too
	 * large to go inline is uploaded again instead: the file behind the handle may have expired or been deleted.
	 */
	async fallbackContext(context: Context, model: Model, signal?: AbortSignal): Promise<Context> {
		// Only reached after a provider rejected a request; keep these modules off the startup path.
		const { contextHasProviderFiles, inlineProviderFileBlocks }: typeof ContextImages = require("./context-images");
		const hasProviderFiles = contextHasProviderFiles(context);
		let oversized = false;
		if (hasProviderFiles) {
			const { uploadedMediaExceedsInline }: typeof ProviderFiles = require("./provider-files");
			oversized = uploadedMediaExceedsInline(context, model);
		}
		if (oversized) {
			await this.#geminiLargeMedia?.invalidateContext(context, model);
			await this.#current?.invalidateProviderFiles(context, model);
			const inline = inlineProviderFileBlocks(context);
			return inline === context ? context : await this.decorateContext(inline, model, undefined, undefined, signal);
		}
		if (this.#current) {
			if (hasProviderFiles) {
				await this.#geminiLargeMedia?.invalidateContext(context, model);
			}
			return await this.#current.fallbackContext(context, model);
		}
		if (!hasProviderFiles) return context;
		await this.#geminiLargeMedia?.invalidateContext(context, model);
		return inlineProviderFileBlocks(context);
	}

	/** Forward URL quarantine hints to the active {@link ImageUrlService}, when enabled. */
	quarantine(provider: string, reason: string): void {
		this.#current?.quarantine(provider, reason);
	}

	/** Stop observing settings and shut down the current service. */
	dispose(): void {
		this.#unwatchImages();
		this.#unwatchMediaAutoUpload();
		this.#current?.stop();
		this.#current = undefined;
		this.#geminiLargeMedia = undefined;
		this.#saveCacheBestEffort();
		this.#sharedProviderFileCache = undefined;
	}

	#saveCacheBestEffort(): void {
		try {
			this.#sharedProviderFileCache?.cache.save();
		} catch (error) {
			logger.warn("blob-broker: failed to persist provider-file cache", { error: errorMessage(error) });
		}
	}

	#providerFileCache(): ProviderFileCache {
		const { ProviderFileCache: CacheCtor }: typeof ProviderFileTypes = require("./provider-file-types");
		const { providerFileCachePath: cachePathFn }: typeof Broker = require("./service");
		const targetPath = cachePathFn(this.#settings, this.#projectDir());
		if (this.#sharedProviderFileCache?.path === targetPath) {
			return this.#sharedProviderFileCache.cache;
		}
		this.#saveCacheBestEffort();
		const cache = new CacheCtor(targetPath);
		this.#sharedProviderFileCache = { path: targetPath, cache };
		return cache;
	}

	#build(): ImageUrlService | undefined {
		if (!cfgImagesUrlsEnabled.get(this.#settings)) return undefined;
		// Backend clients and transports are only needed when image URL publishing is enabled.
		const { createImageUrlServiceFromSettings }: typeof Broker = require("./service");
		const service = createImageUrlServiceFromSettings(this.#settings, this.#projectDir(), this.#resolveCredential, {
			providerFileCache: this.#providerFileCache(),
		});
		service?.prewarm();
		return service;
	}

	#buildGeminiLargeMedia(): ProviderFileManager {
		const { createGeminiLargeMediaManager }: typeof Broker = require("./service");
		return createGeminiLargeMediaManager(this.#settings, this.#projectDir(), this.#resolveCredential, {
			providerFileCache: this.#providerFileCache(),
		});
	}

	#rebuild(): void {
		const previous = this.#current;
		this.#generation++;
		this.#geminiLargeMedia = undefined;
		this.#current = this.#build();
		previous?.stop();
		logger.debug("blob-broker: image URL service rebuilt from settings", { enabled: this.#current !== undefined });
	}
}
