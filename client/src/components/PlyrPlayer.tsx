import {useEffect, useRef} from "react";
import Plyr from "plyr";
import "plyr/dist/plyr.css";
import {bindPlyrTouchGestures} from "./plyrTouchGestures.ts";

type PlyrPlayerProps = {
	src: string;
	autoPlay?: boolean;
};

function getPlyrConstructor(): typeof Plyr {
	const mod = Plyr as unknown as {default?: typeof Plyr};
	return mod.default ?? Plyr;
}

/**
 * 用命令式创建 video，避免 React StrictMode / Plyr 互相改 DOM 导致控件消失。
 */
export default function PlyrPlayer({src, autoPlay = true}: PlyrPlayerProps) {
	const hostRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		const host = hostRef.current;
		if (!host || !src) return;

		host.innerHTML = "";

		const video = document.createElement("video");
		video.playsInline = true;
		video.preload = "metadata";
		video.src = src;
		video.style.width = "100%";
		video.style.maxHeight = "70vh";
		video.style.background = "#000";
		host.appendChild(video);

		let player: Plyr | null = null;
		let unbindGestures: (() => void) | undefined;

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
		} catch (err) {
			console.error("[PlyrPlayer] init failed, fallback to native controls", err);
			video.controls = true;
			if (autoPlay) {
				void video.play().catch(() => undefined);
			}
		}

		return () => {
			unbindGestures?.();
			try {
				player?.destroy();
			} catch {
				// ignore
			}
			host.innerHTML = "";
		};
	}, [autoPlay, src]);

	return <div ref={hostRef} className="plyr-player-wrap" />;
}
