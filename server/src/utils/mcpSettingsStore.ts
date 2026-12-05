import {createHash, randomBytes, randomUUID} from "node:crypto";
import {basename} from "node:path";
import type {McpKeyInfo, McpKeyPatch, McpLogDirectory, McpPermission} from "../../../shared/mcpPermissions.js";
import {vaultDecrypt, vaultEncrypt} from "./vaultCrypto.js";
import {getConfigContent, getVaultDb, unixNow, upsertConfig} from "./vaultDb.js";

const LOG_ROOTS_CONFIG = "mcp_log_directories";

type McpKeyRow = {
	id: string;
	name: string;
	hint: string;
	enabled: number;
	permissions: string;
	created_at: number;
	can_copy: number;
};

const KEY_SUMMARY_COLUMNS = "id, name, hint, enabled, permissions, created_at, token_enc IS NOT NULL AS can_copy";

function toPublic(row: McpKeyRow): McpKeyInfo {
	return {
		id: row.id,
		name: row.name,
		hint: row.hint,
		enabled: Boolean(row.enabled),
		permissions: JSON.parse(row.permissions) as McpPermission[],
		createdAt: row.created_at,
		canCopy: Boolean(row.can_copy)
	};
}

function hashKey(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

export function listMcpKeys(): McpKeyInfo[] {
	return (getVaultDb().prepare(
		`SELECT ${KEY_SUMMARY_COLUMNS} FROM mcp_key ORDER BY created_at DESC, rowid DESC`
	).all() as McpKeyRow[]).map(toPublic);
}

export function createMcpKey(name: string, permissions: McpPermission[], keyMaterial: string): {key: McpKeyInfo; token: string} {
	const token = `ntmcp_${randomBytes(32).toString("base64url")}`;
	const row: McpKeyRow = {
		id: randomUUID(), name, hint: `ntmcp_…${token.slice(-6)}`, enabled: 1,
		permissions: JSON.stringify([...new Set(permissions)]), created_at: unixNow(), can_copy: 1
	};
	getVaultDb().prepare(
		"INSERT INTO mcp_key (id, name, hint, token_hash, token_enc, enabled, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
	).run(row.id, row.name, row.hint, hashKey(token), vaultEncrypt(token, keyMaterial), row.enabled, row.permissions, row.created_at);
	return {key: toPublic(row), token};
}

export function updateMcpKey(id: string, {enabled, permissions}: McpKeyPatch): boolean {
	const encoded = permissions ? JSON.stringify([...new Set(permissions)]) : null;
	return getVaultDb().prepare("UPDATE mcp_key SET enabled = COALESCE(?, enabled), permissions = COALESCE(?, permissions) WHERE id = ?")
		.run(enabled === undefined ? null : Number(enabled), encoded, id).changes > 0;
}

export function readMcpKeyToken(id: string, keyMaterial: string): string | null | undefined {
	const row = getVaultDb().prepare("SELECT token_enc, token_hash FROM mcp_key WHERE id = ?").get(id) as
		{token_enc: string | null; token_hash: string} | undefined;
	if (!row) return undefined;
	if (row.token_enc === null) return null;
	const token = vaultDecrypt(row.token_enc, keyMaterial);
	if (hashKey(token) !== row.token_hash) throw new Error("MCP 密钥数据不一致");
	return token;
}

export function reencryptMcpKeyTokens(fromKey: string, toKey: string): void {
	const db = getVaultDb();
	const rows = db.prepare("SELECT id, token_enc FROM mcp_key WHERE token_enc IS NOT NULL").all() as
		{id: string; token_enc: string}[];
	const update = db.prepare("UPDATE mcp_key SET token_enc = ? WHERE id = ?");
	for (const row of rows) {
		update.run(vaultEncrypt(vaultDecrypt(row.token_enc, fromKey), toKey), row.id);
	}
}

export function deleteMcpKey(id: string): boolean {
	return getVaultDb().prepare("DELETE FROM mcp_key WHERE id = ?").run(id).changes > 0;
}

export function mcpKeyFromAuthorization(authorization: string | undefined): McpKeyInfo | null {
	const match = /^Bearer (ntmcp_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? "");
	if (!match) return null;
	const row = getVaultDb().prepare(
		`SELECT ${KEY_SUMMARY_COLUMNS} FROM mcp_key WHERE token_hash = ? AND enabled = 1`
	).get(hashKey(match[1]!)) as McpKeyRow | undefined;
	return row ? toPublic(row) : null;
}

export function getEnabledMcpPermissions(id: string): McpPermission[] | undefined {
	const row = getVaultDb().prepare("SELECT permissions FROM mcp_key WHERE id = ? AND enabled = 1").get(id) as
		{permissions: string} | undefined;
	return row ? JSON.parse(row.permissions) as McpPermission[] : undefined;
}

export function listMcpLogDirectories(): McpLogDirectory[] {
	const raw = getConfigContent(LOG_ROOTS_CONFIG);
	return raw ? JSON.parse(raw) as McpLogDirectory[] : [];
}

export function saveMcpLogDirectories(paths: string[]): McpLogDirectory[] {
	const previous = new Map(listMcpLogDirectories().map((directory) => [directory.path, directory]));
	const directories = [...new Set(paths)].map((path) => previous.get(path) ?? {
		id: randomUUID(), path, name: basename(path)
	});
	upsertConfig(LOG_ROOTS_CONFIG, JSON.stringify(directories), "MCP 授权日志目录");
	return directories;
}

export function clearMcpSettings(): void {
	const db = getVaultDb();
	db.transaction(() => {
		db.prepare("DELETE FROM mcp_key").run();
		db.prepare("DELETE FROM app_config WHERE id = ?").run(LOG_ROOTS_CONFIG);
	})();
}
