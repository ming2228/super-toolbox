import {sharedCredentials} from "./connectionShares.js";
import {nextSnowflakeId} from "./snowflake.js";
import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {getVaultDb, unixNow} from "./vaultDb.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";

export type RedisAccountPublic = {
	id: string;
	name: string;
	host: string;
	port: number;
	db: number;
	tls: boolean;
	keyDelimiter?: string;
	updateAt: number;
};

export type RedisAccountInput = {
	name: string;
	host: string;
	port: number;
	db?: number;
	username?: string;
	password?: string;
	tls?: boolean;
	keyDelimiter?: string;
};

type RedisAccountRow = {
	id: string;
	update_at: number;
	name: string;
	host: string;
	port: number;
	db: number;
	tls: number;
	key_delimiter: string | null;
	username_enc: string;
	password_enc: string;
};

function normalizeKeyDelimiter(input?: string): string | null {
	const d = input?.trim();
	if (!d || d === ":") return null;
	if (d.length > 4) throw Object.assign(new Error("Key 分隔符长度不能超过 4"), {statusCode: 400});
	return d;
}

function rowToPublic(row: RedisAccountRow): RedisAccountPublic {
	return {
		id: row.id,
		name: row.name,
		host: row.host,
		port: row.port,
		db: row.db,
		tls: row.tls === 1,
		keyDelimiter: row.key_delimiter ?? undefined,
		updateAt: row.update_at
	};
}

function getRow(id: string): RedisAccountRow | null {
	return getVaultDb()
		.prepare(`SELECT * FROM redis_account WHERE id = ?`)
		.get(id) as RedisAccountRow | undefined ?? null;
}

function assertUniqueName(name: string, excludeId?: string): void {
	const row = excludeId
		? (getVaultDb()
				.prepare(`SELECT id FROM redis_account WHERE name = ? AND id != ?`)
				.get(name.trim(), excludeId) as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM redis_account WHERE name = ?`)
				.get(name.trim()) as {id: string} | undefined);
	if (row) {
		throw Object.assign(new Error("连接名称已存在"), {statusCode: 400});
	}
}

function decryptCredential(enc: string): string {
	return vaultDecrypt(enc, resolveActiveKeyMaterial());
}

export function listRedisAccounts(): RedisAccountPublic[] {
	const rows = getVaultDb()
		.prepare(`SELECT * FROM redis_account ORDER BY name`)
		.all() as RedisAccountRow[];
	return rows.map(rowToPublic);
}

export function createRedisAccount(input: RedisAccountInput): RedisAccountPublic {
	requireVaultUnlocked();
	assertUniqueName(input.name);

	const usernamePlain = input.username?.trim() ?? "";
	const passwordPlain = input.password ?? "";
	const keyMaterial = resolveActiveKeyMaterial();
	const now = unixNow();
	const id = nextSnowflakeId();

	getVaultDb()
		.prepare(
			`INSERT INTO redis_account (
				id, update_at, name, host, port, db, tls, key_delimiter,
				username_enc, password_enc
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			now,
			input.name.trim(),
			input.host.trim(),
			input.port || 6379,
			input.db ?? 0,
			input.tls ? 1 : 0,
			normalizeKeyDelimiter(input.keyDelimiter),
			vaultEncrypt(usernamePlain, keyMaterial),
			vaultEncrypt(passwordPlain, keyMaterial)
		);

	return rowToPublic(getRow(id)!);
}

export function updateRedisAccount(id: string, input: RedisAccountInput): RedisAccountPublic {
	requireVaultUnlocked();
	const existing = getRow(id);
	if (!existing) {
		throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	}
	assertUniqueName(input.name, id);

	let usernamePlain: string;
	if (input.username !== undefined && input.username.trim() !== "") {
		usernamePlain = input.username.trim();
	} else {
		usernamePlain = decryptCredential(existing.username_enc);
	}
	let passwordPlain: string;
	if (input.password !== undefined && input.password !== "") {
		passwordPlain = input.password;
	} else {
		passwordPlain = decryptCredential(existing.password_enc);
	}

	const db = input.db !== undefined ? input.db : existing.db;
	const tls = input.tls !== undefined ? (input.tls ? 1 : 0) : existing.tls;
	const keyDelimiter =
		input.keyDelimiter !== undefined ? normalizeKeyDelimiter(input.keyDelimiter) : existing.key_delimiter;

	const keyMaterial = resolveActiveKeyMaterial();
	const now = unixNow();

	getVaultDb()
		.prepare(
			`UPDATE redis_account SET
				update_at = ?, name = ?, host = ?, port = ?, db = ?, tls = ?, key_delimiter = ?,
				username_enc = ?, password_enc = ?
			WHERE id = ?`
		)
		.run(
			now,
			input.name.trim(),
			input.host.trim(),
			input.port || existing.port,
			db,
			tls,
			keyDelimiter,
			vaultEncrypt(usernamePlain, keyMaterial),
			vaultEncrypt(passwordPlain, keyMaterial),
			id
		);

	return rowToPublic(getRow(id)!);
}

export function deleteRedisAccount(id: string): void {
	requireVaultUnlocked();
	const result = getVaultDb().prepare(`DELETE FROM redis_account WHERE id = ?`).run(id);
	if (result.changes === 0) {
		throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	}
}

export function getRedisAccountForConnect(id: string): {
	id: string;
	name: string;
	host: string;
	port: number;
	db: number;
	tls: boolean;
	keyDelimiter?: string;
	username: string;
	password: string;
} {
	requireVaultUnlocked();
	const shared = sharedCredentials("redis", id);
	if (shared) return shared;
	const row = getRow(id);
	if (!row) {
		throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	}
	return {
		id: row.id,
		name: row.name,
		host: row.host,
		port: row.port,
		db: row.db,
		tls: row.tls === 1,
		keyDelimiter: row.key_delimiter ?? undefined,
		username: decryptCredential(row.username_enc),
		password: decryptCredential(row.password_enc)
	};
}

export function reencryptAllRedisAccounts(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const reencrypt = database.transaction(() => {
		const rows = database.prepare(`SELECT * FROM redis_account ORDER BY id`).all() as RedisAccountRow[];
		const now = unixNow();
		const update = database.prepare(
			`UPDATE redis_account SET username_enc = ?, password_enc = ?, update_at = ? WHERE id = ?`
		);
		for (const row of rows) {
			const usernamePlain = vaultDecrypt(row.username_enc, fromKey);
			const passwordPlain = vaultDecrypt(row.password_enc, fromKey);
			update.run(
				vaultEncrypt(usernamePlain, toKey),
				vaultEncrypt(passwordPlain, toKey),
				now,
				row.id
			);
		}
	});
	reencrypt();
}

export function deleteAllRedisAccounts(): void {
	getVaultDb().prepare(`DELETE FROM redis_account`).run();
}
