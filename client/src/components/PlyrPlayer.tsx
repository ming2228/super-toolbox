import {useEffect, useRef} from "react";
import Plyr from "plyr";
import "plyr/dist/plyr.css";
import {bindPlyrTouchGestures} from "./plyrTouchGestures.ts";
import localFiles from "../http/localFiles.ts";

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
		// 视频更宽 → 贴齐可用宽度，高度自适应
		return {width: maxW, height: Math.round(maxW / videoRatio)};
	}
	// 视频更高 → 贴齐可用高度，宽度自适应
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
		// 覆盖 Plyr 自带的 aspect-ratio / padding-bottom，改用我们算好的外框尺寸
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

		const video = document.createElement("video");
		video.playsInline = true;
		video.preload = "metadata";
		video.src = src;
		video.style.width = "100%";
		video.style.height = "100%";
		video.style.background = "#000";
		host.appendChild(video);

		let player: Plyr | null = null;
		let unbindGestures: (() => void) | undefined;
		let contentMd5: string | null = null;
		let coverUploaded = false;
		let coverCaptureInFlight = false;
		let lastSent = 0;
		let coverCaptureBound = false;
		let cancelled = false;

		const report = (pos: number, dur: number | null) => {
			if (!projectId || !relPath || !contentMd5) return;
			void localFiles.saveMediaProgress({
				projectId,
				contentMd5,
				path: relPath,
				position: pos,
				duration: dur
			});
		};

		const onTimeUpdate = () => {
			if (!player) return;
			const now = Date.now();
			if (now - lastSent < 5000) return;
			lastSent = now;
			report(player.currentTime, player.duration || null);
		};

		const onPause = () => {
			if (!player) return;
			report(player.currentTime, player.duration || null);
		};

		let onPlayingCapture: () => void = () => undefined;

		const unbindCoverCapture = () => {
			if (!coverCaptureBound) return;
			coverCaptureBound = false;
			player?.off("playing", onPlayingCapture);
		};

		const tryCaptureCover = async (videoEl: HTMLVideoElement) => {
			if (
				!projectId ||
				!contentMd5 ||
				coverUploaded ||
				coverCaptureInFlight ||
				cancelled
			) {
				return;
			}
			coverCaptureInFlight = true;
			unbindCoverCapture();
			try {
				const w = videoEl.videoWidth;
				const h = videoEl.videoHeight;
				if (!w || !h) return;
				const canvas = document.createElement("canvas");
				const maxW = 480;
				const scale = Math.min(1, maxW / w);
				canvas.width = Math.round(w * scale);
				canvas.height = Math.round(h * scale);
				const ctx = canvas.getContext("2d");
				if (!ctx) return;
				ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
				const blob = await new Promise<Blob | null>((res) =>
					canvas.toBlob(res, "image/jpeg", 0.85)
				);
				if (!blob || cancelled) return;
				const r = await localFiles.uploadMediaCover(projectId, contentMd5, blob);
				if (r.code === 200) coverUploaded = true;
			} catch {
				// ignore
			}
		};

		onPlayingCapture = () => {
			if (coverUploaded || coverCaptureInFlight) return;
			window.setTimeout(() => void tryCaptureCover(video), 400);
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
				keyboard: {focused: true, global: true},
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

				// Plyr 设置默认是两级菜单；我们只有倍速时，打开设置直接进入倍速列表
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
				void Promise.resolve(player.play()).catch(() => undefined);
			});

			player.on("timeupdate", onTimeUpdate);
			player.on("pause", onPause);

			if (projectId && relPath) {
				void localFiles.resolveMediaMeta(projectId, relPath).then((res) => {
					if (cancelled || res.code !== 200 || !res.result || !player) return;
					contentMd5 = res.result.contentMd5;
					coverUploaded = res.result.hasCover;
					const pos = res.result.position;
					const dur = res.result.duration;
					const canResume =
						pos > 5 && (dur == null || dur <= 0 || pos < dur - 15);

					const applyResume = () => {
						if (!canResume || !player) return;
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

					if (!coverUploaded && !coverCaptureBound) {
						coverCaptureBound = true;
						player.on("playing", onPlayingCapture);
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
			if (player) {
				report(player.currentTime, player.duration || null);
			}
			window.removeEventListener("resize", resizeToFit);
			video.removeEventListener("loadedmetadata", resizeToFit);
			unbindGestures?.();
			try {
				player?.off("timeupdate", onTimeUpdate);
				player?.off("pause", onPause);
				unbindCoverCapture();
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
