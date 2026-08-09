import {useEffect, useRef} from "react";
import Plyr from "plyr";
import "plyr/dist/plyr.css";
import {bindPlyrTouchGestures} from "./plyrTouchGestures.ts";
import localFiles, {needsRemuxPlayback, playbackUrl} from "../http/localFiles.ts";

type PlyrPlayerProps = {
	src: string;
	autoPlay?: boolean;
	projectId?: string;
	relPath?: string;
};

/** 预留给页面顶栏/面包屑等，避免视频贴满整窗后把导航顶没 */
const VIEWPORT_PADDING_X = 32;
const VIEWPORT_PADDING_Y = 160;

function getPlyrConstructor(): typeof Plyr {
	const mod = Plyr as unknown as {default?: typeof Plyr};
	return mod.default ?? Plyr;
}

/** 在可用区域内按原始比例 contain 最大化 */
function fitContainSize(
	videoW: number,
	videoH: number,
	maxW: number,
	maxH: number
): {width: number; height: number} {
	if (videoW <= 0 || videoH <= 0 || maxW <= 0 || maxH <= 0) {
		return {width: Math.max(0, maxW), height: Math.max(0, maxH)};
	}
	const videoRatio = videoW / videoH;
	const boxRatio = maxW / maxH;
	if (videoRatio > boxRatio) {
		return {width: maxW, height: Math.round(maxW / videoRatio)};
	}
	return {width: Math.round(maxH * videoRatio), height: maxH};
}

function applyPlayerSize(host: HTMLElement, width: number, height: number) {
	host.style.width = `${width}px`;
	host.style.height = `${height}px`;
	host.style.maxWidth = "100%";
	host.style.marginInline = "auto";

	const plyr = host.querySelector<HTMLElement>(".plyr");
	const wrapper = host.querySelector<HTMLElement>(".plyr__video-wrapper");
	const video = host.querySelector<HTMLVideoElement>("video");

	if (plyr) {
		plyr.style.width = "100%";
		plyr.style.height = "100%";
		plyr.style.maxHeight = "none";
	}
	if (wrapper) {
		wrapper.style.width = "100%";
		wrapper.style.height = "100%";
		wrapper.style.maxHeight = "none";
		wrapper.style.aspectRatio = "auto";
		wrapper.style.paddingBottom = "0";
	}
	if (video) {
		video.style.width = "100%";
		video.style.height = "100%";
		video.style.maxHeight = "none";
		video.style.objectFit = "contain";
	}
}

/**
 * 用命令式创建 video，避免 React StrictMode / Plyr 互相改 DOM 导致控件消失。
 * FLV 走 remux 管道；播放器不挂封面。
 */
export default function PlyrPlayer({
	src,
	autoPlay = true,
	projectId,
	relPath
}: PlyrPlayerProps) {
	const hostRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		const host = hostRef.current;
		if (!host || !src) return;

		host.innerHTML = "";
		host.style.width = "";
		host.style.height = "";

		const isRemux = Boolean(relPath && needsRemuxPlayback(relPath));
		let remuxOffset = 0;
		let remuxReloading = false;

		const video = document.createElement("video");
		video.playsInline = true;
		video.setAttribute("playsinline", "true");
		video.setAttribute("webkit-playsinline", "true");
		video.preload = "metadata";
		video.src = src;
		video.style.width = "100%";
		video.style.height = "100%";
		video.style.background = "#000";
		host.appendChild(video);

		let player: Plyr | null = null;
		let unbindGestures: (() => void) | undefined;
		let contentMd5: string | null = null;
		let lastSent = 0;
		let cancelled = false;
		let ended = false;
		let metaDuration: number | null = null;

		const mediaPosition = () => remuxOffset + (player?.currentTime || video.currentTime || 0);

		const reportProgress = (pos: number, dur: number | null) => {
			if (!projectId || !relPath || !contentMd5) return;
			void localFiles.saveMediaProgress({
				projectId,
				contentMd5,
				path: relPath,
				position: pos,
				duration: dur
			});
		};

		const endSession = (pos: number, dur: number | null) => {
			if (ended || !projectId || !relPath || !contentMd5) return;
			ended = true;
			void localFiles.endMediaSession({
				projectId,
				contentMd5,
				path: relPath,
				position: pos,
				duration: dur
			});
		};

		const reloadRemuxAt = (absoluteSec: number) => {
			if (!isRemux || !projectId || !relPath || remuxReloading || cancelled) return;
			remuxReloading = true;
			remuxOffset = Math.max(0, absoluteSec);
			video.src = playbackUrl(projectId, relPath, remuxOffset);
			video.load();
			void Promise.resolve(video.play())
				.catch(() => undefined)
				.finally(() => {
					remuxReloading = false;
				});
		};

		const onTimeUpdate = () => {
			if (!player || remuxReloading) return;
			const now = Date.now();
			if (now - lastSent < 5000) return;
			lastSent = now;
			reportProgress(mediaPosition(), metaDuration ?? (player.duration || null));
		};

		const onPause = () => {
			if (!player || remuxReloading) return;
			reportProgress(mediaPosition(), metaDuration ?? (player.duration || null));
		};

		/** remux 流无法可靠字节 seek：拖动进度条时用新的 t= 重开管道 */
		const onSeeked = () => {
			if (!isRemux || !player || remuxReloading || cancelled) return;
			const abs = remuxOffset + (player.currentTime || 0);
			// 仅当相对时间被大幅改动（用户拖动）时重开；忽略微小抖动
			if (player.currentTime < 0.5 && remuxOffset > 0) {
				// 重开后 currentTime 回到 0，属正常
				return;
			}
			// 若仍在同一管道内小幅 seek，浏览器缓冲内可能成功；大幅跳跃则重开
			const buffered = video.buffered;
			let inBuffer = false;
			for (let i = 0; i < buffered.length; i++) {
				if (player.currentTime >= buffered.start(i) && player.currentTime <= buffered.end(i)) {
					inBuffer = true;
					break;
				}
			}
			if (!inBuffer && abs > remuxOffset + 1) {
				reloadRemuxAt(abs);
			}
		};

		const resizeToFit = () => {
			const vw = video.videoWidth;
			const vh = video.videoHeight;
			if (!vw || !vh) return;

			const parentW = host.parentElement?.clientWidth || window.innerWidth;
			const maxW = Math.max(160, Math.min(parentW, window.innerWidth - VIEWPORT_PADDING_X));
			const maxH = Math.max(160, window.innerHeight - VIEWPORT_PADDING_Y);
			const {width, height} = fitContainSize(vw, vh, maxW, maxH);
			applyPlayerSize(host, width, height);

			if (player) {
				(player as unknown as {ratio?: string}).ratio = `${vw}:${vh}`;
			}
		};

		video.addEventListener("loadedmetadata", resizeToFit);
		video.addEventListener("seeked", onSeeked);

		try {
			const PlyrCtor = getPlyrConstructor();
			player = new PlyrCtor(video, {
				controls: [
					"play-large",
					"play",
					"progress",
					"current-time",
					"duration",
					"mute",
					"volume",
					"settings",
					"pip",
					"fullscreen"
				],
				settings: ["speed"],
				keyboard: {focused: true, global: false},
				seekTime: 10,
				autoplay: autoPlay,
				storage: {enabled: false},
				i18n: {
					speed: "倍速",
					normal: "1.0x"
				}
			});

			player.on("ready", () => {
				if (!player) return;

				unbindGestures = bindPlyrTouchGestures(player);
				resizeToFit();

				const settingsBtn = (player.elements as {buttons?: {settings?: HTMLElement}}).buttons
					?.settings;
				const openSpeedPanel = () => {
					const settings = (
						player as unknown as {
							elements?: {
								settings?: {
									popup?: HTMLElement;
									buttons?: {speed?: HTMLElement};
								};
							};
						}
					).elements?.settings;
					if (!settings?.popup || settings.popup.hidden) return;
					settings.buttons?.speed?.click();
				};
				settingsBtn?.addEventListener("click", () => {
					window.setTimeout(openSpeedPanel, 0);
				});

				if (!autoPlay) return;
				void Promise.resolve(player.play()).catch(() => {
					// 移动端无手势 autoplay 被拒时，露出中央播放钮
				});
			});

			player.on("timeupdate", onTimeUpdate);
			player.on("pause", onPause);

			if (projectId && relPath) {
				void localFiles.resolveMediaMeta(projectId, relPath).then((res) => {
					if (cancelled || res.code !== 200 || !res.result || !player) return;
					contentMd5 = res.result.contentMd5;
					const pos = res.result.position;
					const dur = res.result.duration;
					metaDuration = dur;

					const canResume =
						pos > 5 && (dur == null || dur <= 0 || pos < dur - 15);

					if (isRemux && canResume) {
						reloadRemuxAt(pos);
						return;
					}

					const applyResume = () => {
						if (!canResume || !player || isRemux) return;
						try {
							player.currentTime = pos;
						} catch {
							// ignore
						}
					};

					player.on("loadedmetadata", applyResume);
					if (player.media && (player.media as HTMLVideoElement).readyState >= 1) {
						applyResume();
					}
				});
			}
		} catch (err) {
			console.error("[PlyrPlayer] init failed, fallback to native controls", err);
			video.controls = true;
			if (autoPlay) {
				void video.play().catch(() => undefined);
			}
		}

		window.addEventListener("resize", resizeToFit);

		return () => {
			cancelled = true;
			endSession(mediaPosition(), metaDuration);
			window.removeEventListener("resize", resizeToFit);
			video.removeEventListener("loadedmetadata", resizeToFit);
			video.removeEventListener("seeked", onSeeked);
			unbindGestures?.();
			try {
				player?.off("timeupdate", onTimeUpdate);
				player?.off("pause", onPause);
				player?.destroy();
			} catch {
				// ignore
			}
			host.innerHTML = "";
			host.style.width = "";
			host.style.height = "";
		};
	}, [autoPlay, src, projectId, relPath]);

	return <div ref={hostRef} className="plyr-player-wrap" />;
}
