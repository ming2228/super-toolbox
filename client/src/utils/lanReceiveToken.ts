import {userStorage} from "./userStorage.ts";
export const LAN_RECEIVE_TOKEN_KEY = "super-toolbox:lan-receive-token";

export type LanReceiveStored = {token: string; expiresAt: number};

export function readLanReceiveToken(): LanReceiveStored | null {
	try {
		const raw = userStorage.getItem(LAN_RECEIVE_TOKEN_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as unknown;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			typeof (parsed as LanReceiveStored).token !== "string" ||
			typeof (parsed as LanReceiveStored).expiresAt !== "number"
		) {
			return null;
		}
		return {token: (parsed as LanReceiveStored).token, expiresAt: (parsed as LanReceiveStored).expiresAt};
	} catch {
		return null;
	}
}

export function writeLanReceiveToken(v: LanReceiveStored): void {
	try {
		userStorage.setItem(LAN_RECEIVE_TOKEN_KEY, JSON.stringify(v));
	} catch {
		// quota / private mode
	}
}

export function clearLanReceiveToken(): void {
	try {
		userStorage.removeItem(LAN_RECEIVE_TOKEN_KEY);
	} catch {
		// ignore
	}
}
