import {sharedCredentials} from "./connectionShares.js";
import {nextSnowflakeId} from "./snowflake.js";
import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {deleteAllMysqlConns as deleteAllMysqlConnRows, getVaultDb, unixNow} from "./vaultDb.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";
import type {MysqlProfile, MysqlSettings, MysqlTransport} from "../../../../shared/databaseManager.js";

export type MysqlConnPublic = MysqlProfile;

export type MysqlConnInput = {
	name: string;
	host: string;
	port: number;
	user: string;
	password: string;
	transport?: MysqlTransport;
	settings?: MysqlSettings;
	sshSecret?: string;
};

type MysqlConnRow = {
	id: string;
	update_at: number;
	name: string;
	host: string;
	port: number;
	user: string;
	password_enc: string;
	transport_json: string;
	settings_json: string;
	ssh_secret_enc: string;
};

const NAME_MAX = 255;
const connectionChangeListeners = new Set<(id: string) => void>();

export function onMysqlConnChange(listener: (id: string) => void): () => void {
	connectionChangeListeners.add(listener);
	return () => {
		connectionChangeListeners.delete(listener);
	};
}

function notifyConnectionChange(id: string): void {
	for (const listener of connectionChangeListeners) listener(id);
}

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
	const transport = JSON.parse(row.transport_json) as MysqlTransport;
	return {
		id: row.id,
		name: row.name,
		host: row.host,
		port: row.port,
		user: row.user,
		updateAt: row.update_at,
		...(transport.tls || transport.serverPublicKey || transport.ssh ? {transport} : {}),
		settings: JSON.parse(row.settings_json) as MysqlSettings
	};
}

function getRow(id: string): MysqlConnRow | null {
	return getVaultDb()
		.prepare(`SELECT * FROM mysql_conn WHERE id = ?`)
		.get(id) as MysqlConnRow | undefined ?? null;
}

export function listMysqlConns(): MysqlConnPublic[] {
	const rows = getVaultDb()
		.prepare(`SELECT id, update_at, name, host, port, user, transport_json, settings_json FROM mysql_conn ORDER BY update_at DESC`)
		.all() as MysqlConnRow[];
	return rows.map(rowToPublic);
}

export function listMcpMysqlConns() {
	const rows = getVaultDb().prepare(`
		SELECT id, name, host, port, settings_json,
			json_extract(transport_json, '$.tls') = 1 AS tls,
			json_type(transport_json, '$.ssh') = 'object' AS ssh
		FROM mysql_conn ORDER BY update_at DESC
	`).all() as {
		id: string; name: string; host: string; port: number; settings_json: string; tls: number | null; ssh: number | null;
	}[];
	return rows.map(({id, name, host, port, settings_json, tls, ssh}) => {
		const settings = JSON.parse(settings_json) as MysqlSettings;
		return {
			id, name, host, port, readOnly: Boolean(settings.readOnly),
			transaction: settings.transaction === "manual" ? "manual" : "auto",
			switchSchema: settings.switchSchema === "manual" || settings.switchSchema === "disabled" ? settings.switchSchema : "auto",
			databases: Array.isArray(settings.databases) ? settings.databases.filter((name) => typeof name === "string") : null,
			transport: {tls: Boolean(tls), ssh: Boolean(ssh)}
		};
	});
}

export function getMysqlConn(id: string): MysqlConnPublic | null {
	const row = getRow(id);
	return row ? rowToPublic(row) : null;
}

export function createMysqlConn(input: MysqlConnInput): MysqlConnPublic {
	requireVaultUnlocked();
	if (input.transport?.ssh && !input.sshSecret) throw Object.assign(new Error("请填写 SSH 密码或私钥"), {statusCode: 400});
	const name = normalizeName(input.name);
	assertUniqueName(name);
	const keyMaterial = resolveActiveKeyMaterial();
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO mysql_conn (id, update_at, name, host, port, user, password_enc, transport_json, settings_json, ssh_secret_enc)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(id, now, name, input.host.trim(), input.port, input.user.trim(), vaultEncrypt(input.password, keyMaterial),
			JSON.stringify(input.transport ?? {}), JSON.stringify(input.settings ?? {}),
			input.transport?.ssh && input.sshSecret ? vaultEncrypt(input.sshSecret, keyMaterial) : "");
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
	const previousSsh = (JSON.parse(existing.transport_json) as MysqlTransport).ssh;
	const ssh = input.transport === undefined ? previousSsh : input.transport.ssh;
	if (ssh && input.sshSecret === undefined && (previousSsh?.auth !== ssh.auth || !existing.ssh_secret_enc)) {
		throw Object.assign(new Error("请填写 SSH 密码或私钥"), {statusCode: 400});
	}
	const sshSecretEnc = !ssh ? "" : input.sshSecret !== undefined
		? vaultEncrypt(input.sshSecret, keyMaterial)
		: previousSsh?.auth === ssh.auth ? existing.ssh_secret_enc : "";

	const now = unixNow();
	getVaultDb()
		.prepare(
			`UPDATE mysql_conn SET update_at = ?, name = ?, host = ?, port = ?, user = ?, password_enc = ?,
			 transport_json = ?, settings_json = ?, ssh_secret_enc = ? WHERE id = ?`
		)
		.run(now, name, host, port, user, passwordEnc, input.transport ? JSON.stringify(input.transport) : existing.transport_json,
			input.settings ? JSON.stringify(input.settings) : existing.settings_json, sshSecretEnc, id);
	notifyConnectionChange(id);
	return rowToPublic(getRow(id)!);
}

export function deleteMysqlConn(id: string): void {
	requireVaultUnlocked();
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	getVaultDb().prepare(`DELETE FROM mysql_conn WHERE id = ?`).run(id);
	notifyConnectionChange(id);
}

export function getMysqlConnSecrets(
	id: string
): {host: string; port: number; user: string; password: string; transport?: MysqlTransport} {
	requireVaultUnlocked();
	const row = getRow(id);
	if (!row) throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	const keyMaterial = resolveActiveKeyMaterial();
	const {transport} = rowToPublic(row);
	return {
		host: row.host,
		port: row.port,
		user: row.user,
		password: vaultDecrypt(row.password_enc, keyMaterial),
		...(transport ? {transport} : {})
	};
}

export function getOrBuildName(host: string, port: number): string {
	const displayName = buildDisplayName(host, port);
	const existing = getVaultDb()
		.prepare(`SELECT id FROM mysql_conn WHERE name = ?`)
		.get(displayName) as {id: string} | undefined;
	return existing ? displayName : `MySQL @ ${displayName}`;
}

export function getDatabaseCredentials(id: string): Omit<MysqlConnInput, "name"> {
	const shared = sharedCredentials("mysql", id);
	if (shared) {
		requireVaultUnlocked();
		return shared;
	}
	const login = getMysqlConnSecrets(id);
	const row = getRow(id)!;
	return {
		...login,
		settings: JSON.parse(row.settings_json) as MysqlSettings,
		sshSecret: row.ssh_secret_enc ? vaultDecrypt(row.ssh_secret_enc, resolveActiveKeyMaterial()) : undefined
	};
}

export function reencryptAllMysqlConns(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const reencrypt = database.transaction(() => {
		const rows = database
			.prepare(`SELECT id, password_enc, ssh_secret_enc FROM mysql_conn ORDER BY id`)
			.all() as Pick<MysqlConnRow, "id" | "password_enc" | "ssh_secret_enc">[];
		const now = unixNow();
		const update = database.prepare(`UPDATE mysql_conn SET password_enc = ?, ssh_secret_enc = ?, update_at = ? WHERE id = ?`);
		const rotate = (encoded: string) => encoded ? vaultEncrypt(vaultDecrypt(encoded, fromKey), toKey) : "";
		for (const row of rows) {
			update.run(rotate(row.password_enc), rotate(row.ssh_secret_enc), now, row.id);
		}
	});
	reencrypt();
}

export function clearMysqlConnSecrets(): void {
	getVaultDb().prepare(`UPDATE mysql_conn SET password_enc = '', ssh_secret_enc = ''`).run();
}

export function deleteAllMysqlConns(): void {
	const connections = getVaultDb().prepare("SELECT id FROM mysql_conn").all() as {id: string}[];
	deleteAllMysqlConnRows();
	for (const {id} of connections) notifyConnectionChange(id);
}
