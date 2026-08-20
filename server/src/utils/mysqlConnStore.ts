import {nextSnowflakeId} from "./snowflake.js";
import {vaultDecrypt, vaultEncrypt} from "./vaultCrypto.js";
import {deleteAllMysqlConns, getVaultDb, unixNow} from "./vaultDb.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";

export type MysqlConnPublic = {
	id: string;
	name: string;
	host: string;
	port: number;
	user: string;
	updateAt: number;
};

export type MysqlConnInput = {
	name: string;
	host: string;
	port: number;
	user: string;
	password: string;
};

type MysqlConnRow = {
	id: string;
	update_at: number;
	name: string;
	host: string;
	port: number;
	user: string;
	password_enc: string;
};

const NAME_MAX = 255;

function normalizeName(name: string): string {
	const n = name.trim();
	if (!n) throw Object.assign(new Error("名称不能为空"), {statusCode: 400});
	if (n.length > NAME_MAX) throw Object.assign(new Error("名称过长"), {statusCode: 400});
	return n;
}

function buildDisplayName(host: string, port: number): string {
	return `${host}:${port}`;
}

function assertUniqueName(name: string, excludeId?: string): void {
	const row = excludeId
		? (getVaultDb()
				.prepare(`SELECT id FROM mysql_conn WHERE name = ? AND id != ?`)
				.get(name.trim(), excludeId) as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM mysql_conn WHERE name = ?`)
				.get(name.trim()) as {id: string} | undefined);
	if (row) {
		throw Object.assign(new Error("连接名称已存在"), {statusCode: 400});
	}
}

function rowToPublic(row: MysqlConnRow): MysqlConnPublic {
	return {
		id: row.id,
		name: row.name,
		host: row.host,
		port: row.port,
		user: row.user,
		updateAt: row.update_at
	};
}

function getRow(id: string): MysqlConnRow | null {
	return getVaultDb()
		.prepare(`SELECT * FROM mysql_conn WHERE id = ?`)
		.get(id) as MysqlConnRow | undefined ?? null;
}

export function listMysqlConns(): MysqlConnPublic[] {
	const rows = getVaultDb()
		.prepare(`SELECT id, update_at, name, host, port, user, password_enc FROM mysql_conn ORDER BY update_at DESC`)
		.all() as MysqlConnRow[];
	return rows.map(rowToPublic);
}

export function getMysqlConn(id: string): MysqlConnPublic | null {
	const row = getRow(id);
	return row ? rowToPublic(row) : null;
}

export function createMysqlConn(input: MysqlConnInput): MysqlConnPublic {
	requireVaultUnlocked();
	const name = normalizeName(input.name);
	assertUniqueName(name);
	const keyMaterial = resolveActiveKeyMaterial();
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO mysql_conn (id, update_at, name, host, port, user, password_enc)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`
		)
		.run(id, now, name, input.host.trim(), input.port, input.user.trim(), vaultEncrypt(input.password, keyMaterial));
	return rowToPublic(getRow(id)!);
}

export function updateMysqlConn(id: string, input: Partial<MysqlConnInput>): MysqlConnPublic {
	requireVaultUnlocked();
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("连接不存在"), {statusCode: 404});

	const keyMaterial = resolveActiveKeyMaterial();
	const name = input.name !== undefined ? normalizeName(input.name) : existing.name;
	assertUniqueName(name, id);
	const host = input.host !== undefined ? input.host.trim() : existing.host;
	const port = input.port ?? existing.port;
	const user = input.user !== undefined ? input.user.trim() : existing.user;
	const passwordEnc =
		input.password !== undefined ? vaultEncrypt(input.password, keyMaterial) : existing.password_enc;

	const now = unixNow();
	getVaultDb()
		.prepare(
			`UPDATE mysql_conn SET update_at = ?, name = ?, host = ?, port = ?, user = ?, password_enc = ? WHERE id = ?`
		)
		.run(now, name, host, port, user, passwordEnc, id);
	return rowToPublic(getRow(id)!);
}

export function deleteMysqlConn(id: string): void {
	requireVaultUnlocked();
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	getVaultDb().prepare(`DELETE FROM mysql_conn WHERE id = ?`).run(id);
}

export function getMysqlConnSecrets(
	id: string
): {host: string; port: number; user: string; password: string} {
	requireVaultUnlocked();
	const row = getRow(id);
	if (!row) throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	const keyMaterial = resolveActiveKeyMaterial();
	return {
		host: row.host,
		port: row.port,
		user: row.user,
		password: vaultDecrypt(row.password_enc, keyMaterial)
	};
}

export function getOrBuildName(host: string, port: number): string {
	const displayName = buildDisplayName(host, port);
	const existing = getVaultDb()
		.prepare(`SELECT id FROM mysql_conn WHERE name = ?`)
		.get(displayName) as {id: string} | undefined;
	return existing ? displayName : `MySQL @ ${displayName}`;
}

export function reencryptAllMysqlConns(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const reencrypt = database.transaction(() => {
		const rows = database
			.prepare(`SELECT id, password_enc FROM mysql_conn ORDER BY id`)
			.all() as {id: string; password_enc: string}[];
		const now = unixNow();
		const update = database.prepare(`UPDATE mysql_conn SET password_enc = ?, update_at = ? WHERE id = ?`);
		for (const row of rows) {
			if (!row.password_enc) {
				update.run("", now, row.id);
				continue;
			}
			const plain = vaultDecrypt(row.password_enc, fromKey);
			update.run(vaultEncrypt(plain, toKey), now, row.id);
		}
	});
	reencrypt();
}

export function clearMysqlConnSecrets(): void {
	getVaultDb().prepare(`UPDATE mysql_conn SET password_enc = ''`).run();
}

export {deleteAllMysqlConns};
