import {createHash, randomBytes, randomUUID} from "node:crypto";
import {basename} from "node:path";
import type {McpKeyInfo, McpLogDirectory, McpPermission} from "../../../shared/mcpPermissions.js";
import {getConfigContent, getVaultDb, unixNow, upsertConfig} from "./vaultDb.js";

const LOG_ROOTS_CONFIG = "mcp_log_directories";

type McpKeyRow = {
	id: string;
	name: string;
	hint: string;
	enabled: number;
	permissions: string;
	created_at: number;
};

function toPublic(row: McpKeyRow): McpKeyInfo {
	return {
		id: row.id,
		name: row.name,
		hint: row.hint,
		enabled: Boolean(row.enabled),
		permissions: JSON.parse(row.permissions) as McpPermission[],
		createdAt: row.created_at
	};
}

function hashKey(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

export function listMcpKeys(): McpKeyInfo[] {
	return (getVaultDb().prepare(
		"SELECT id, name, hint, enabled, permissions, created_at FROM mcp_key ORDER BY created_at DESC, rowid DESC"
	).all() as McpKeyRow[]).map(toPublic);
}

export function createMcpKey(name: string, permissions: McpPermission[]): {key: McpKeyInfo; token: string} {
	const token = `ntmcp_${randomBytes(32).toString("base64url")}`;
	const row: McpKeyRow = {
		id: randomUUID(), name, hint: `ntmcp_…${token.slice(-6)}`, enabled: 1,
		permissions: JSON.stringify([...new Set(permissions)]), created_at: unixNow()
	};
	getVaultDb().prepare(
		"INSERT INTO mcp_key (id, name, hint, token_hash, enabled, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
	).run(row.id, row.name, row.hint, hashKey(token), row.enabled, row.permissions, row.created_at);
	return {key: toPublic(row), token};
}

export function setMcpKeyEnabled(id: string, enabled: boolean): boolean {
	return getVaultDb().prepare("UPDATE mcp_key SET enabled = ? WHERE id = ?").run(Number(enabled), id).changes > 0;
}

export function deleteMcpKey(id: string): boolean {
	return getVaultDb().prepare("DELETE FROM mcp_key WHERE id = ?").run(id).changes > 0;
}

export function mcpKeyFromAuthorization(authorization: string | undefined): McpKeyInfo | null {
	const match = /^Bearer (ntmcp_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? "");
	if (!match) return null;
	const row = getVaultDb().prepare(
		"SELECT id, name, hint, enabled, permissions, created_at FROM mcp_key WHERE token_hash = ? AND enabled = 1"
	).get(hashKey(match[1]!)) as McpKeyRow | undefined;
	return row ? toPublic(row) : null;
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
