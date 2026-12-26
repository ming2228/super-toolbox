import {getDeviceKeyMaterial} from "../../storage/native.js";
import {clearDatabaseClipboards, reencryptDatabaseClipboards} from "./databaseClipboardStore.js";
import {deleteAllCosAccounts, reencryptAllCosAccounts} from "./cosAccountStore.js";
import {deleteAllMysqlConns, reencryptAllMysqlConns} from "./mysqlConnStore.js";
import {deleteAllRedisAccounts, reencryptAllRedisAccounts} from "./redisAccountStore.js";
import {clearSqlProjectSecrets, reencryptAllSqlProjectSecrets} from "./sqlProjectStore.js";
import {clearHttpClientSecrets, reencryptHttpClientSecrets} from "./httpClientStore.js";
import {clearLoopResults, reencryptLoopResults} from "./httpClientLoopResults.js";
import {clearLoopConfig, reencryptLoopConfig} from "./httpClientLoopStore.js";
import {clearMcpSettings, reencryptMcpKeyTokens} from "./mcpSettingsStore.js";
import {VAULT_CANARY_PLAIN, vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {
	CIPHER_ID_CANARY,
	clearUserKeyHint,
	deleteAllCiphers,
	getCipher,
	getRedisKeyFilterPreference as getRedisKeyFilterPreferenceFromDb,
	getRedisSelectedDbPreferences as getRedisSelectedDbPreferencesFromDb,
	getUserKeyHint,
	getVaultDb,
	isUserKeyEnabled,
	normalizeUserKeyHint,
	setRedisKeyFilterPreference as setRedisKeyFilterPreferenceInDb,
	setRedisSelectedDbPreferences as setRedisSelectedDbPreferencesInDb,
	setUserKeyEnabled,
	setUserKeyHint,
	unixNow,
	upsertCipher
} from "./vaultDb.js";
import {
	clearVaultSession,
	getUnlockFailCount,
	getVaultSessionIdleTimeoutMs,
	getVaultSessionKey,
	isVaultUnlocked,
	recordUnlockFailure,
	resetUnlockFailures,
	setVaultSession
} from "./vaultSession.js";

export type IdleUnit = "minutes" | "hours";

export type RedisKeyFilterPreference = {locked: boolean; value: string};

export function getRedisKeyFilterPreference(): RedisKeyFilterPreference {
	return getRedisKeyFilterPreferenceFromDb();
}

export function setRedisKeyFilterPreference(preference: RedisKeyFilterPreference): void {
	setRedisKeyFilterPreferenceInDb(preference);
}

export function getRedisSelectedDbPreferences(): Record<string, number> {
	return getRedisSelectedDbPreferencesFromDb();
}

export function setRedisSelectedDbPreferences(preferences: Record<string, number>): void {
	setRedisSelectedDbPreferencesInDb(preferences);
}

function validationError(message: string): Error {
	return Object.assign(new Error(message), {statusCode: 400});
}

function lockedError(message: string): Error {
	return Object.assign(new Error(message), {statusCode: 403, vaultLocked: true});
}

export function idleToMs(value: number, unit: IdleUnit): number {
	if (value < 1) {
		throw validationError("idle timeout 必须 >= 1");
	}
	return unit === "minutes" ? value * 60_000 : value * 3_600_000;
}

export function getVaultStatus(): {
	userKeyEnabled: boolean;
	unlocked: boolean;
	failCount: number;
	keyHint: string | null;
} {
	const userKeyEnabled = isUserKeyEnabled();
	return {
		userKeyEnabled,
		unlocked: !userKeyEnabled || isVaultUnlocked(),
		failCount: getUnlockFailCount(),
		keyHint: userKeyEnabled ? getUserKeyHint() : null
	};
}

export function resolveActiveKeyMaterial(): string {
	if (!isUserKeyEnabled()) {
		return getDeviceKeyMaterial();
	}
	const sessionKey = getVaultSessionKey();
	if (!sessionKey) {
		throw lockedError("请先输入密钥");
	}
	return sessionKey;
}

export function requireVaultUnlocked(): void {
	if (isUserKeyEnabled() && !isVaultUnlocked()) {
		throw lockedError("请先解锁密钥");
	}
}

function assertBusinessCipherId(id: string): void {
	if (id === CIPHER_ID_CANARY) {
		throw validationError("保留 id 不可用于业务密文");
	}
}

function writeCanary(keyMaterial: string): void {
	upsertCipher(CIPHER_ID_CANARY, vaultEncrypt(VAULT_CANARY_PLAIN, keyMaterial));
}

function verifyKeyViaCanary(keyMaterial: string): void {
	const ciphertext = getCipher(CIPHER_ID_CANARY);
	if (!ciphertext) {
		throw lockedError("请先设置密钥");
	}
	try {
		const plain = vaultDecrypt(ciphertext, keyMaterial);
		if (plain !== VAULT_CANARY_PLAIN) {
			throw new Error("密钥不正确");
		}
	} catch {
		throw validationError("密钥不正确");
	}
}

export function reencryptAllCiphers(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const reencrypt = database.transaction(() => {
		const rows = database
			.prepare(`SELECT id, ciphertext FROM cipher_store ORDER BY id`)
			.all() as {id: string; ciphertext: string}[];
		const now = unixNow();
		const update = database.prepare(
			`UPDATE cipher_store SET ciphertext = ?, update_at = ? WHERE id = ?`
		);
		for (const row of rows) {
			const plaintext = vaultDecrypt(row.ciphertext, fromKey);
			const ciphertext = vaultEncrypt(plaintext, toKey);
			update.run(ciphertext, now, row.id);
		}
	});
	reencrypt();
}

function reencryptVaultData(fromKey: string, toKey: string): void {
	reencryptAllCiphers(fromKey, toKey);
	reencryptAllRedisAccounts(fromKey, toKey);
	reencryptAllCosAccounts(fromKey, toKey);
	reencryptAllSqlProjectSecrets(fromKey, toKey);
	reencryptAllMysqlConns(fromKey, toKey);
	reencryptDatabaseClipboards(fromKey, toKey);
	reencryptHttpClientSecrets(fromKey, toKey);
	reencryptLoopConfig(fromKey, toKey);
	reencryptLoopResults(fromKey, toKey);
	reencryptMcpKeyTokens(fromKey, toKey);
	writeCanary(toKey);
}

export function putCipherPlain(id: string, plaintext: string): void {
	assertBusinessCipherId(id);
	const keyMaterial = resolveActiveKeyMaterial();
	upsertCipher(id, vaultEncrypt(plaintext, keyMaterial));
}

export function getCipherPlain(id: string): string {
	const ciphertext = getCipher(id);
	if (!ciphertext) {
		throw new Error("密文不存在");
	}
	return vaultDecrypt(ciphertext, resolveActiveKeyMaterial());
}

export function verifyUserKey(key: string): void {
	try {
		verifyKeyViaCanary(key);
	} catch (err) {
		recordUnlockFailure();
		throw err;
	}
	resetUnlockFailures();
}

export function setUserKey(input: {
	key: string;
	confirmKey: string;
	idleTimeout: number;
	idleUnit: IdleUnit;
	hint?: string;
}): void {
	if (isUserKeyEnabled()) {
		throw validationError("已设置用户密钥，请使用修改密钥");
	}
	if (input.key !== input.confirmKey) {
		throw validationError("两次输入的密钥不一致");
	}
	if (input.key.length < 6) {
		throw validationError("密钥长度不能少于 6 位");
	}
	const normalizedHint = normalizeUserKeyHint(input.hint ?? "");
	const fromKey = getDeviceKeyMaterial();
	getVaultDb().transaction(() => {
		reencryptVaultData(fromKey, input.key);
		setUserKeyEnabled(true);
		setUserKeyHint(normalizedHint);
	})();
	setVaultSession(input.key, idleToMs(input.idleTimeout, input.idleUnit));
	resetUnlockFailures();
}

export function unlockUserKey(input: {key: string; idleTimeout: number; idleUnit: IdleUnit}): void {
	try {
		verifyKeyViaCanary(input.key);
	} catch (err) {
		recordUnlockFailure();
		throw err;
	}
	setVaultSession(input.key, idleToMs(input.idleTimeout, input.idleUnit));
	resetUnlockFailures();
}

export function modifyUserKey(input: {
	oldKey: string;
	newKey: string;
	confirmNewKey: string;
	hint?: string;
}): void {
	if (input.newKey !== input.confirmNewKey) {
		throw validationError("两次输入的新密钥不一致");
	}
	if (input.newKey.length < 6) {
		throw validationError("密钥长度不能少于 6 位");
	}
	const normalizedHint = input.hint !== undefined ? normalizeUserKeyHint(input.hint) : undefined;
	verifyKeyViaCanary(input.oldKey);
	getVaultDb().transaction(() => {
		reencryptVaultData(input.oldKey, input.newKey);
		if (normalizedHint !== undefined) setUserKeyHint(normalizedHint);
	})();
	const idleMs = getVaultSessionIdleTimeoutMs() || 30 * 60_000;
	setVaultSession(input.newKey, idleMs);
}

export function resetToDefaultKey(input: {oldKey: string}): void {
	verifyKeyViaCanary(input.oldKey);
	// 重置为默认同时清空全部加密信息（含校验行）
	deleteAllCiphers();
	deleteAllRedisAccounts();
	deleteAllCosAccounts();
	deleteAllMysqlConns();
	clearDatabaseClipboards();
	clearSqlProjectSecrets();
	clearHttpClientSecrets();
	clearLoopConfig();
	clearLoopResults();
	clearMcpSettings();
	setUserKeyEnabled(false);
	clearUserKeyHint();
	clearVaultSession();
	resetUnlockFailures();
}

export function wipeResetAfterFailures(): void {
	if (getUnlockFailCount() < 3) {
		throw validationError("密钥错误次数不足，无法重置");
	}
	deleteAllCiphers();
	deleteAllRedisAccounts();
	deleteAllCosAccounts();
	deleteAllMysqlConns();
	clearDatabaseClipboards();
	clearSqlProjectSecrets();
	clearHttpClientSecrets();
	clearLoopConfig();
	clearLoopResults();
	clearMcpSettings();
	setUserKeyEnabled(false);
	clearUserKeyHint();
	clearVaultSession();
	resetUnlockFailures();
}
