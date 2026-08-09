import type Plyr from "plyr";

type GestureMode = "none" | "seek" | "volume";

type PlyrElements = {
	container?: HTMLElement;
	controls?: HTMLElement;
};

function formatSeekHint(delta: number, current: number, duration: number): string {
	const target = Math.min(Math.max(0, current + delta), duration || current + delta);
	const sign = delta >= 0 ? "+" : "-";
	const abs = Math.abs(delta);
	const mm = Math.floor(target / 60);
	const ss = Math.floor(target % 60)
		.toString()
		.padStart(2, "0");
	return `${sign}${abs.toFixed(0)}s → ${mm}:${ss}`;
}

function isOnControls(target: EventTarget | null, container: HTMLElement): boolean {
	if (!(target instanceof Element)) return false;
	return Boolean(
		target.closest(".plyr__controls") ||
			target.closest(".plyr__menu") ||
			target.closest(".plyr__control") ||
			target.closest(".plyr__control--overlaid") ||
			target.closest("button") ||
			(container.querySelector(".plyr__controls")?.contains(target) ?? false)
	);
}

/**
 * 移动端手势：左右滑调进度，右侧上下滑调音量。
 */
export function bindPlyrTouchGestures(player: Plyr): () => void {
	const container = (player.elements as PlyrElements).container;
	if (!container) return () => undefined;

	const tip = document.createElement("div");
	tip.className = "plyr-gesture-tip";
	tip.hidden = true;
	container.appendChild(tip);

	let mode: GestureMode = "none";
	let startX = 0;
	let startY = 0;
	let startTime = 0;
	let startVolume = 1;
	let active = false;

	const showTip = (text: string) => {
		tip.textContent = text;
		tip.hidden = false;
	};

	const hideTip = () => {
		tip.hidden = true;
		tip.textContent = "";
	};

	const onStart = (e: TouchEvent) => {
		if (e.touches.length !== 1) return;
		if (isOnControls(e.target, container)) return;
		const t = e.touches[0];
		active = true;
		mode = "none";
		startX = t.clientX;
		startY = t.clientY;
		startTime = player.currentTime || 0;
		startVolume = typeof player.volume === "number" ? player.volume : 1;
	};

	const onMove = (e: TouchEvent) => {
		if (!active || e.touches.length !== 1) return;
		const t = e.touches[0];
		const dx = t.clientX - startX;
		const dy = t.clientY - startY;
		const absX = Math.abs(dx);
		const absY = Math.abs(dy);

		if (mode === "none") {
			if (absX < 12 && absY < 12) return;
			const nextMode: GestureMode = absX >= absY ? "seek" : "volume";
			// 音量仅右侧半屏，避免误触
			if (nextMode === "volume") {
				const rect = container.getBoundingClientRect();
				if (startX < rect.left + rect.width * 0.45) {
					active = false;
					return;
				}
			}
			mode = nextMode;
		}

		e.preventDefault();

		const rect = container.getBoundingClientRect();
		if (mode === "seek") {
			const duration = player.duration || 0;
			const span = Math.max(30, Math.min(duration > 0 ? duration * 0.45 : 90, 180));
			const delta = (dx / Math.max(rect.width, 1)) * span;
			const next = Math.min(Math.max(0, startTime + delta), duration || startTime + delta);
			showTip(formatSeekHint(delta, startTime, duration));
			if (Number.isFinite(next)) {
				player.currentTime = next;
			}
			return;
		}

		const delta = -dy / Math.max(rect.height, 1);
		const next = Math.min(Math.max(0, startVolume + delta), 1);
		player.volume = next;
		if (next > 0 && player.muted) player.muted = false;
		showTip(`音量 ${Math.round(next * 100)}%`);
	};

	const onEnd = () => {
		if (!active) return;
		active = false;
		mode = "none";
		window.setTimeout(hideTip, 400);
	};

	container.addEventListener("touchstart", onStart, {passive: true});
	container.addEventListener("touchmove", onMove, {passive: false});
	container.addEventListener("touchend", onEnd);
	container.addEventListener("touchcancel", onEnd);

	return () => {
		container.removeEventListener("touchstart", onStart);
		container.removeEventListener("touchmove", onMove);
		container.removeEventListener("touchend", onEnd);
		container.removeEventListener("touchcancel", onEnd);
		tip.remove();
	};
}
