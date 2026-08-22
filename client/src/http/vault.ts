import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/vault");

export type VaultIdleUnit = "minutes" | "hours";

export type VaultStatus = {
	userKeyEnabled: boolean;
	unlocked: boolean;
	failCount: number;
	keyHint: string | null;
};

function getStatus() {
	return defaultInstance.get<VaultStatus>(BASE_URL + "/status");
}

function getRedisKeyFilterPreference() {
	return defaultInstance.get<{locked: boolean; value: string}>(BASE_URL + "/redis-key-filter");
}

function setRedisKeyFilterPreference(body: {locked: boolean; value: string}) {
	return defaultInstance.put<null>(BASE_URL + "/redis-key-filter", body);
}

function getRedisSelectedDbPreferences() {
	return defaultInstance.get<Record<string, number>>(BASE_URL + "/redis-selected-dbs");
}

function setRedisSelectedDbPreferences(body: Record<string, number>) {
	return defaultInstance.put<null>(BASE_URL + "/redis-selected-dbs", body);
}

function setKey(body: {
	key: string;
	confirmKey: string;
	idleTimeout: number;
	idleUnit: VaultIdleUnit;
	hint?: string;
}) {
	return defaultInstance.post<null>(BASE_URL + "/set-key", body);
}

function verifyKey(body: {key: string}) {
	return defaultInstance.post<null>(BASE_URL + "/verify-key", body);
}

function unlock(body: {key: string; idleTimeout: number; idleUnit: VaultIdleUnit}) {
	return defaultInstance.post<null>(BASE_URL + "/unlock", body);
}

function modifyKey(body: {
	oldKey: string;
	newKey: string;
	confirmNewKey: string;
	hint?: string;
}) {
	return defaultInstance.post<null>(BASE_URL + "/modify-key", body);
}

function resetToDefault(body: {oldKey: string}) {
	return defaultInstance.post<null>(BASE_URL + "/reset-to-default", body);
}

function wipeReset() {
	return defaultInstance.post<null>(BASE_URL + "/wipe-reset", {});
}

function lock() {
	return defaultInstance.post<null>(BASE_URL + "/lock", {});
}

function putCipher(id: string, plaintext: string) {
	return defaultInstance.put<null>(BASE_URL + "/ciphers/" + encodeURIComponent(id), {plaintext});
}

function getCipher(id: string) {
	return defaultInstance.get<{plaintext: string}>(BASE_URL + "/ciphers/" + encodeURIComponent(id));
}

export default {
	getStatus,
	getRedisKeyFilterPreference,
	setRedisKeyFilterPreference,
	getRedisSelectedDbPreferences,
	setRedisSelectedDbPreferences,
	setKey,
	verifyKey,
	unlock,
	modifyKey,
	resetToDefault,
	wipeReset,
	lock,
	putCipher,
	getCipher
};
