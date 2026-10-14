import {nextSnowflakeId} from "./snowflake.js";
import {getVaultDb} from "./vaultDb.js";
import {setRequestHeader} from "./httpClientHeaders.js";

export type HttpCookie = {
	id: string;
	name: string;
	value: string;
	domain: string;
	path: string;
};

type CookieRow = {
	name: string;
	value: string;
	domain: string;
	path: string;
};

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function requireEnvironment(environmentId: string): void {
	const row = getVaultDb()
		.prepare(`SELECT id FROM http_environment WHERE id = ?`)
		.get(environmentId) as {id: string} | undefined;
	if (!row) throw httpError(404, "环境不存在");
}

function normalizeCookieInput(input: Omit<HttpCookie, "id">): Omit<HttpCookie, "id"> {
	const name = input.name.trim();
	const domain = input.domain.trim();
	if (!name) throw httpError(400, "name 不能为空");
	if (!domain) throw httpError(400, "domain 不能为空");
	const path = input.path.trim() || "/";
	return {name, value: input.value, domain, path};
}

export function parseSetCookiePair(header: string): {name: string; value: string} | null {
	const first = header.split(";")[0] ?? "";
	const eq = first.indexOf("=");
	if (eq <= 0) return null;
	const name = first.slice(0, eq).trim();
	if (!name) return null;
	return {name, value: first.slice(eq + 1).trim()};
}

export function cookieMatches(row: Pick<CookieRow, "domain" | "path">, hostname: string, pathname: string): boolean {
	if (row.domain !== hostname) return false;
	if (row.path === "/") return true;
	return pathname === row.path || pathname.startsWith(row.path.endsWith("/") ? row.path : `${row.path}/`);
}

export function applyStoredCookies(environmentId: string, url: string, headers: Headers): Headers {
	const env = getVaultDb()
		.prepare(`SELECT cookie_auto FROM http_environment WHERE id = ?`)
		.get(environmentId) as {cookie_auto: number} | undefined;
	if (!env || env.cookie_auto !== 1) return headers;
	const parsed = new URL(url);
	const rows = getVaultDb()
		.prepare(`SELECT name, value, domain, path FROM http_cookie WHERE environment_id = ?`)
		.all(environmentId) as CookieRow[];
	const pairs = rows
		.filter((row) => cookieMatches(row, parsed.hostname, parsed.pathname))
		.map((row) => `${row.name}=${row.value}`);
	if (pairs.length === 0) return headers;
	const extra = pairs.join("; ");
	const existing = headers.get("cookie");
	setRequestHeader(headers, "cookie", existing ? `${existing}; ${extra}` : extra);
	return headers;
}

export function storeSetCookie(environmentId: string, url: string, setCookieHeaders: string[]): void {
	const hostname = new URL(url).hostname;
	const db = getVaultDb();
	const select = db.prepare(
		`SELECT id FROM http_cookie WHERE environment_id = ? AND name = ? AND domain = ? AND path = ?`
	);
	const update = db.prepare(`UPDATE http_cookie SET value = ? WHERE id = ?`);
	const insert = db.prepare(
		`INSERT INTO http_cookie (id, environment_id, name, value, domain, path, expires_at) VALUES (?, ?, ?, ?, ?, ?, NULL)`
	);
	for (const header of setCookieHeaders) {
		const pair = parseSetCookiePair(header);
		if (!pair) continue;
		const existing = select.get(environmentId, pair.name, hostname, "/") as {id: string} | undefined;
		if (existing) {
			update.run(pair.value, existing.id);
		} else {
			insert.run(nextSnowflakeId(), environmentId, pair.name, pair.value, hostname, "/");
		}
	}
}

export function clearCookies(environmentId: string): void {
	getVaultDb().prepare(`DELETE FROM http_cookie WHERE environment_id = ?`).run(environmentId);
}

export function listCookies(environmentId: string): HttpCookie[] {
	return getVaultDb()
		.prepare(
			`SELECT id, name, value, domain, path FROM http_cookie WHERE environment_id = ? ORDER BY name, domain`
		)
		.all(environmentId) as HttpCookie[];
}

export function createCookie(environmentId: string, input: Omit<HttpCookie, "id">): HttpCookie {
	requireEnvironment(environmentId);
	const normalized = normalizeCookieInput(input);
	const id = nextSnowflakeId();
	getVaultDb()
		.prepare(
			`INSERT INTO http_cookie (id, environment_id, name, value, domain, path, expires_at) VALUES (?, ?, ?, ?, ?, ?, NULL)`
		)
		.run(id, environmentId, normalized.name, normalized.value, normalized.domain, normalized.path);
	return {id, ...normalized};
}

export function updateCookie(id: string, patch: Omit<HttpCookie, "id">): HttpCookie {
	const existing = getVaultDb()
		.prepare(`SELECT id FROM http_cookie WHERE id = ?`)
		.get(id) as {id: string} | undefined;
	if (!existing) throw httpError(404, "Cookie 不存在");
	const normalized = normalizeCookieInput(patch);
	getVaultDb()
		.prepare(`UPDATE http_cookie SET name = ?, value = ?, domain = ?, path = ? WHERE id = ?`)
		.run(normalized.name, normalized.value, normalized.domain, normalized.path, id);
	return {id, ...normalized};
}

export function deleteCookie(environmentId: string, id: string): void {
	const result = getVaultDb()
		.prepare(`DELETE FROM http_cookie WHERE id = ? AND environment_id = ?`)
		.run(id, environmentId);
	if (result.changes === 0) throw httpError(404, "Cookie 不存在");
}
