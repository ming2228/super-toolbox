import {userStorage} from "./userStorage.ts";
export type PlayerPreferences = {volume: number; muted: boolean; speed: number};
type PreferencesStorage = Pick<Storage, "getItem" | "setItem">;
export const PLAYER_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 4];
const KEY = "super-toolbox:player-preferences:v1";

function normalize(value: unknown): PlayerPreferences {
	const input = value && typeof value === "object" ? value as Partial<PlayerPreferences> : {};
	return {
		volume: typeof input.volume === "number" && Number.isFinite(input.volume) ? Math.max(0, Math.min(1, input.volume)) : 1,
		muted: typeof input.muted === "boolean" ? input.muted : false,
		speed: typeof input.speed === "number" && PLAYER_SPEEDS.includes(input.speed) ? input.speed : 1
	};
}

export function createPlayerPreferences(storage: PreferencesStorage) {
	const load = (): PlayerPreferences => {
		try { return normalize(JSON.parse(storage.getItem(KEY) ?? "null")); }
		catch { return normalize(null); }
	};
	return {
		load,
		save(changes: Partial<PlayerPreferences>): void {
			try { storage.setItem(KEY, JSON.stringify(normalize({...load(), ...changes}))); }
			catch { /* Private mode or a full cache must not interrupt playback. */ }
		}
	};
}

export const playerPreferences = createPlayerPreferences({
	getItem: key => userStorage.getItem(key),
	setItem: (key, value) => userStorage.setItem(key, value)
});
