import {useEffect, useId, useRef, useState} from "react";
import type {ReactNode} from "react";
import {createPortal} from "react-dom";
import {Alert, Button, Slider, Spin} from "antd";
import Plyr from "plyr";
import "plyr/dist/plyr.css";
import "./PlyrPlayer.css";
import {bindPlyrTouchGestures} from "./plyrTouchGestures.ts";
import localFiles, {needsRemuxPlayback, playbackUrl} from "../http/localFiles.ts";
import type {MediaMeta} from "../http/localFiles.ts";
import {wheelVolume} from "../utils/playerVolume.ts";
import {browserHistory} from "../utils/browserHistory.ts";
import {PLAYER_SPEEDS, playerPreferences} from "../utils/playerPreferences.ts";

type PlyrPlayerProps = {
	src: string;
	autoPlay?: boolean;
	projectId?: string;
	relPath?: string;
	onEnded?: () => void;
	controlsAfterSettings?: ReactNode;
	autoNext?: boolean;
	onAutoNextChange?: (enabled: boolean) => void;
};

function clock(seconds: number) {
	return Math.floor(seconds / 60) + ":" + Math.floor(seconds % 60).toString().padStart(2, "0");
}

/** Keep one media element across episodes: Safari grants autoplay permission per element. */
export default function PlyrPlayer({src, autoPlay = true, projectId, relPath, onEnded, controlsAfterSettings, autoNext, onAutoNextChange}: PlyrPlayerProps) {
	const hostRef = useRef<HTMLDivElement>(null);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const playerRef = useRef<Plyr | null>(null);
	const finishRef = useRef<() => void>(() => undefined);
	const onEndedRef = useRef(onEnded);
	onEndedRef.current = onEnded;
	const seekRef = useRef<(seconds: number) => void>(() => undefined);
	const retryRef = useRef<() => void>(() => undefined);
	const containerId = "playback-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");
	const [position, setPosition] = useState(0);
	const [duration, setDuration] = useState<number | null>(null);
	const [seeking, setSeeking] = useState<number | null>(null);
	const [controlsSlot, setControlsSlot] = useState<HTMLElement | null>(null);
	const [settingsSlot, setSettingsSlot] = useState<HTMLElement | null>(null);
	const [volumeHint, setVolumeHint] = useState<number | null>(null);
	const hasAutoNextSetting = autoNext !== undefined && onAutoNextChange !== undefined;
	const isRemux = Boolean(projectId && relPath && needsRemuxPlayback(relPath));

	// Player setup is independent of the selected episode and its saved progress.
	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const preferences = playerPreferences.load();
		const video = document.createElement("video");
		video.volume = preferences.volume;
		video.muted = preferences.muted;
		video.defaultPlaybackRate = preferences.speed;
		video.playbackRate = preferences.speed;
		video.playsInline = true;
		video.setAttribute("webkit-playsinline", "true");
		video.preload = "metadata";
		host.appendChild(video);
		videoRef.current = video;
		let disposed = false;
		let slot: HTMLDivElement | null = null;
		let settingsFooter: HTMLDivElement | null = null;
		let unbindSettings: (() => void) | undefined;
		let volumeTimer: ReturnType<typeof setTimeout> | undefined;
		let menuTimer: ReturnType<typeof setTimeout> | undefined;
		const connectControls = () => {
			if (disposed || slot) return;
			const settingsButton = host.querySelector<HTMLButtonElement>("[data-plyr='settings']");
			const settingsMenu = settingsButton?.closest<HTMLElement>(".plyr__menu");
			if (!settingsButton || !settingsMenu) return;
			slot = document.createElement("div");
			slot.className = "plyr__controls__item share-playback-control-slot";
			settingsMenu.after(slot);
			setControlsSlot(slot);
			const homeMenu = settingsMenu.querySelector("[id$='-home'] [role='menu']");
			const focusAutoNext = () => settingsFooter?.querySelector<HTMLButtonElement>("button")?.focus();
			if (hasAutoNextSetting && homeMenu) {
				settingsFooter = document.createElement("div");
				settingsFooter.className = "share-playback-settings-slot";
				settingsFooter.setAttribute("role", "none");
				// Native Plyr arrow navigation focuses the next sibling; delegate that to our setting.
				settingsFooter.tabIndex = -1;
				settingsFooter.addEventListener("focus", focusAutoNext);
				homeMenu.append(settingsFooter);
				setSettingsSlot(settingsFooter);
			}
			const closeAfterSelection = (event: Event) => {
				if (event instanceof KeyboardEvent && event.key !== " ") return;
				if (!(event.target instanceof Element)) return;
				const option = event.target.closest<HTMLButtonElement>("[role='menuitemradio']");
				if (!option) return;
				const rate = Number(option.value);
				// HTMLMediaElement.load() restores this rate when changing episodes or FLV streams.
				if (Number.isFinite(rate) && rate > 0) {
					video.defaultPlaybackRate = rate;
					playerPreferences.save({speed: rate});
				}
				clearTimeout(menuTimer);
				menuTimer = setTimeout(() => {
					const popup = settingsMenu.querySelector<HTMLElement>(".plyr__menu__container");
					if (!disposed && popup && !popup.hidden) settingsButton.click();
				}, 0);
			};
			const closeSettingsOnEscape = (event: KeyboardEvent) => {
				const popup = settingsMenu.querySelector<HTMLElement>(".plyr__menu__container");
				if (event.key !== "Escape" || !popup || popup.hidden) return;
				// Consume Escape before the enclosing modal handles it.
				event.preventDefault();
				event.stopPropagation();
				settingsButton.click();
				settingsButton.focus();
			};
			const resetSettingsOnOpen = (event: Event) => {
				if (event instanceof KeyboardEvent && event.key !== " ") return;
				if (!(event.target instanceof Element) || event.target.closest("[data-plyr='settings']") !== settingsButton) return;
				if (settingsButton.getAttribute("aria-expanded") === "true") return;
				const home = settingsMenu.querySelector<HTMLElement>("[id$='-home']");
				const panels = home?.parentElement;
				if (!home || !panels) return;
				// The native back action measures hidden panels as 0x0 and can leave
				// those animation dimensions stuck. Reset visibility without measuring.
				for (const panel of panels.children) {
					if (panel instanceof HTMLElement) panel.hidden = panel !== home;
				}
				panels.style.removeProperty("width");
				panels.style.removeProperty("height");
			};
			settingsMenu.addEventListener("click", closeAfterSelection, true);
			settingsMenu.addEventListener("keyup", closeAfterSelection, true);
			settingsMenu.addEventListener("keydown", closeSettingsOnEscape, true);
			settingsMenu.addEventListener("click", resetSettingsOnOpen, true);
			settingsMenu.addEventListener("keyup", resetSettingsOnOpen, true);
			unbindSettings = () => {
				settingsFooter?.removeEventListener("focus", focusAutoNext);
				settingsMenu.removeEventListener("click", closeAfterSelection, true);
				settingsMenu.removeEventListener("keyup", closeAfterSelection, true);
				settingsMenu.removeEventListener("keydown", closeSettingsOnEscape, true);
				settingsMenu.removeEventListener("click", resetSettingsOnOpen, true);
				settingsMenu.removeEventListener("keyup", resetSettingsOnOpen, true);
			};
		};
		try {
			const PlyrCtor = (Plyr as unknown as {default?: typeof Plyr}).default ?? Plyr;
			playerRef.current = new PlyrCtor(video, {
				controls: ["play-large", "play", "progress", "current-time", "duration", "mute", "volume", "settings", "pip", "fullscreen"],
				settings: ["speed"],
				keyboard: {focused: true, global: false},
				seekTime: 10,
				storage: {enabled: false},
				volume: preferences.volume,
				muted: preferences.muted,
				speed: {selected: preferences.speed, options: PLAYER_SPEEDS},
				fullscreen: {enabled: true, fallback: true, iosNative: false, container: "#" + containerId},
				i18n: {speed: "倍速", normal: "1.0x"}
			});
			connectControls();
			playerRef.current.on("ready", connectControls);
		} catch (err) {
			console.error("[PlyrPlayer] init failed, fallback to native controls", err);
			video.controls = true;
		}
		const saveVolume = () => playerPreferences.save({volume: video.volume, muted: video.muted});
		video.addEventListener("volumechange", saveVolume);
		const container = host.parentElement;
		const onWheel = (event: WheelEvent) => {
			if (event.ctrlKey || !(event.target instanceof Element)) return;
			if (event.target.closest(".share-player-episode-popup, .plyr__menu__container")) return;
			if (!event.target.closest("video, .plyr__video-wrapper, .plyr__control--overlaid, .plyr__volume")) return;
			const next = wheelVolume(video.volume, video.muted, event.deltaY);
			if (!next) return;
			event.preventDefault();
			event.stopPropagation();
			video.volume = next.volume;
			video.muted = next.muted;
			setVolumeHint(Math.round(next.volume * 100));
			clearTimeout(volumeTimer);
			volumeTimer = setTimeout(() => setVolumeHint(null), 1200);
		};
		container?.addEventListener("wheel", onWheel, {passive: false});
		const resize = () => {
			if (!video.videoWidth || !video.videoHeight) return;
			const maxW = Math.max(1, host.parentElement?.clientWidth || window.innerWidth - 32);
			const full = document.fullscreenElement?.id === containerId || host.parentElement?.classList.contains("plyr--fullscreen-fallback");
			const maxH = Math.max(120, window.innerHeight - (full ? 90 : 240));
			const scale = Math.min(maxW / video.videoWidth, maxH / video.videoHeight);
			host.style.width = Math.floor(video.videoWidth * scale) + "px";
			host.style.height = Math.floor(video.videoHeight * scale) + "px";
		};
		video.addEventListener("loadedmetadata", resize);
		window.addEventListener("resize", resize);
		document.addEventListener("fullscreenchange", resize);
		let resizeFrame = 0;
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(resizeFrame);
			// Updating this child's height also resizes its parent: defer writes outside observer delivery.
			resizeFrame = requestAnimationFrame(resize);
		});
		if (host.parentElement) observer.observe(host.parentElement);
		return () => {
			disposed = true;
			unbindSettings?.();
			clearTimeout(volumeTimer);
			clearTimeout(menuTimer);
			video.removeEventListener("volumechange", saveVolume);
			container?.removeEventListener("wheel", onWheel);
			setControlsSlot(null);
			setSettingsSlot(null);
			// Save before Plyr.destroy() resets the media time.
			finishRef.current();
			observer.disconnect();
			cancelAnimationFrame(resizeFrame);
			video.removeEventListener("loadedmetadata", resize);
			window.removeEventListener("resize", resize);
			document.removeEventListener("fullscreenchange", resize);
			playerRef.current?.destroy();
			playerRef.current = null;
			videoRef.current = null;
			video.removeAttribute("src");
			video.load();
			host.replaceChildren();
		};
	}, [containerId, hasAutoNextSetting]);

	useEffect(() => {
		const video = videoRef.current;
		if (!video || !src) return;
		setStatus(isRemux ? "正在准备兼容播放，必要时自动转码…" : "");
		setError("");
		setPosition(0);
		setDuration(null);
		setSeeking(null);
		let offset = 0;
		let reloading = false;
		let forced = false;
		let cancelled = false;
		let sessionEnded = false;
		let mediaMeta: MediaMeta | null = null;
		let metaDuration: number | null = null;
		let lastSent = 0;
		let userSeeked = false;
		const mediaPosition = () => reloading ? offset : offset + (video.currentTime || 0);
		const mediaDuration = () => metaDuration ?? (Number.isFinite(video.duration) && video.duration > 0 ? offset + video.duration : null);
		const persist = () => {
			if (!projectId || !relPath || !mediaMeta || cancelled) return;
			browserHistory.savePlayback(projectId, {...mediaMeta, lastPath: relPath, position: mediaPosition(), duration: mediaDuration()});
		};
		const report = () => { if (!reloading) persist(); };
		const finish = () => {
			if (sessionEnded) return;
			sessionEnded = true;
			persist();
		};
		finishRef.current = finish;
		const play = () => {
			void video.play().catch(err => {
				if (!cancelled && err?.name === "NotAllowedError") setStatus("点击播放按钮继续播放");
			});
		};
		const reloadAt = (seconds: number, shouldPlay = !video.paused) => {
			if (!isRemux || !projectId || !relPath || cancelled) return;
			reloading = true;
			// Avoid opening an empty FFmpeg stream when the slider is dragged to its very end.
			offset = Math.max(0, Math.min(seconds, metaDuration == null ? Infinity : Math.max(0, metaDuration - 0.25)));
			setPosition(offset);
			setError("");
			setStatus(forced ? "正在转码为兼容格式…" : "正在准备兼容播放…");
			video.src = playbackUrl(projectId, relPath, offset, forced);
			video.load();
			if (shouldPlay) play();
		};
		seekRef.current = seconds => { userSeeked = true; reloadAt(seconds); };
		retryRef.current = () => {
			setError("");
			if (isRemux) { forced = true; reloadAt(mediaPosition(), true); }
			else { video.load(); play(); }
		};
		const onTimeUpdate = () => {
			if (cancelled || reloading) return;
			setPosition(mediaPosition());
			if (Date.now() - lastSent >= 5000) { lastSent = Date.now(); report(); }
		};
		const onCanPlay = () => { reloading = false; setStatus(""); setError(""); };
		const onPlay = () => { sessionEnded = false; setStatus(""); };
		const onEnded = () => {
			if (cancelled || video.error) return;
			if (isRemux && metaDuration != null && mediaPosition() < metaDuration - 2) {
				setError("视频流提前中断，请重试或检查服务端 FFmpeg 日志。");
				return;
			}
			finish();
			onEndedRef.current?.();
		};
		const onError = () => {
			if (cancelled) return;
			if (isRemux && !forced) { forced = true; reloadAt(mediaPosition(), true); return; }
			setStatus("");
			setError(isRemux ? "兼容播放失败，请重试或检查服务端 FFmpeg 日志。" : "视频加载或解码失败，请检查文件格式或网络后重试。");
		};
		// FLV shortcuts seek in the original timeline, rather than the relative fMP4 stream.
		const onKeyDown = (event: KeyboardEvent) => {
			if (!isRemux || !(event.target instanceof Element) || !event.target.closest(".plyr")) return;
			if (event.target.closest(".plyr__menu, input, textarea, select")) return;
			if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
				event.preventDefault(); event.stopPropagation();
				userSeeked = true;
				reloadAt(Math.min(metaDuration ?? Infinity, Math.max(0, mediaPosition() + (event.key === "ArrowRight" ? 10 : -10))));
			}
		};
		const container = hostRef.current?.parentElement;
		container?.addEventListener("keydown", onKeyDown, true);
		video.addEventListener("timeupdate", onTimeUpdate);
		video.addEventListener("pause", report);
		video.addEventListener("canplay", onCanPlay);
		video.addEventListener("playing", onPlay);
		video.addEventListener("ended", onEnded);
		video.addEventListener("error", onError);
		window.addEventListener("pagehide", report);
		const onVisibilityChange = () => { if (document.visibilityState === "hidden") report(); };
		document.addEventListener("visibilitychange", onVisibilityChange);
		const unbind = !isRemux && playerRef.current ? bindPlyrTouchGestures(playerRef.current) : undefined;
		video.src = src;
		video.load();
		if (autoPlay) play();
		let applyResume: (() => void) | undefined;
		if (projectId && relPath) {
			void localFiles.resolveMediaMeta(projectId, relPath).then(res => {
				if (cancelled) return;
				if (res.code !== 200 || !res.result) {
					if (isRemux) { setStatus(""); setError(res.message || "读取视频信息失败，请重试。"); }
					return;
				}
				mediaMeta = browserHistory.withPlayback(projectId, res.result);
				metaDuration = mediaMeta.duration;
				setDuration(metaDuration);
				const pos = mediaMeta.position;
				const canResume = !userSeeked && pos > 5 && (metaDuration == null || pos < metaDuration - 15);
				if (!canResume) return;
				if (isRemux) reloadAt(pos, autoPlay);
				else if (video.readyState >= 1) video.currentTime = pos;
				else {
					applyResume = () => { if (!cancelled && !userSeeked) video.currentTime = pos; };
					video.addEventListener("loadedmetadata", applyResume, {once: true});
				}
			}).catch(() => undefined);
		}
		return () => {
			finish();
			cancelled = true;
			finishRef.current = () => undefined;
			seekRef.current = () => undefined;
			retryRef.current = () => undefined;
			unbind?.();
			container?.removeEventListener("keydown", onKeyDown, true);
			if (applyResume) video.removeEventListener("loadedmetadata", applyResume);
			video.removeEventListener("timeupdate", onTimeUpdate);
			video.removeEventListener("pause", report);
			video.removeEventListener("canplay", onCanPlay);
			video.removeEventListener("playing", onPlay);
			video.removeEventListener("ended", onEnded);
			video.removeEventListener("error", onError);
			window.removeEventListener("pagehide", report);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [src, autoPlay, projectId, relPath, isRemux]);

	return <div id={containerId} className={"share-playback" + (isRemux ? " share-playback-remux" : "")}>
		<div ref={hostRef} className="plyr-player-wrap" />
		{controlsSlot && controlsAfterSettings ? createPortal(controlsAfterSettings, controlsSlot) : null}
		{settingsSlot && hasAutoNextSetting ? createPortal(
			<button type="button" role="menuitemcheckbox" aria-label="自动下一集" aria-checked={autoNext}
				className="plyr__control share-playback-auto-next-setting" onClick={() => onAutoNextChange?.(!autoNext)}
				onKeyDown={event => {
					event.stopPropagation();
					if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) event.preventDefault();
				}}
				onKeyUp={event => {
					event.stopPropagation();
					if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
						event.preventDefault();
						event.currentTarget.closest("[role='menu']")?.querySelector<HTMLButtonElement>("[role='menuitem']")?.focus();
					}
				}}><span>自动下一集<span className="share-playback-switch" aria-hidden="true" /></span></button>, settingsSlot
		) : null}
		{volumeHint != null ? <div role="status" className="share-playback-volume-hint">音量 {volumeHint}%</div> : null}
		{isRemux ? <div className="share-playback-timeline">
			<Slider ariaLabelForHandle="视频播放进度" min={0} max={duration || Math.max(position, 1)} step={1} disabled={!duration || !!error}
				value={seeking ?? position} tooltip={{formatter: (value?: number) => clock(value || 0)}} onChange={setSeeking}
				onChangeComplete={value => { seekRef.current(value); setSeeking(null); }} />
			<div>{clock(seeking ?? position)} / {duration ? clock(duration) : "正在读取总时长…"}</div>
		</div> : null}
		{status ? <div role="status" className="share-playback-status">{status.startsWith("点击") ? null : <Spin size="small" />} {status}</div> : null}
		{error ? <Alert type="error" showIcon title={error} action={<Button size="small" onClick={() => retryRef.current()}>重试</Button>} /> : null}
	</div>;
}
