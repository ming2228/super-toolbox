/** Wheel-up raises volume; a muted player starts from silence instead of its saved level. */
export function wheelVolume(current: number, muted: boolean, deltaY: number): {volume: number; muted: boolean} | null {
	if (!Number.isFinite(deltaY) || deltaY === 0) return null;
	const base = muted ? 0 : current;
	const volume = Math.max(0, Math.min(1, Math.round((base + (deltaY < 0 ? 0.05 : -0.05)) * 100) / 100));
	return {volume, muted: volume === 0};
}
