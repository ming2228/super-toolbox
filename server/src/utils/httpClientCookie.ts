import {nextSnowflakeId} from "./snowflake.js";
import {getVaultDb} from "./vaultDb.js";

type CookieRow = {
	name: string;
	value: string;
	domain: string;
	path: string;
};

function parseSetCookiePair(header: string): {name: string; value: string} | null {
	const first = header.split(";")[0] ?? "";
	const eq = first.indexOf("=");
	if (eq <= 0) return null;
	const name = first.slice(0, eq).trim();
	if (!name) return null;
	return {name, value: first.slice(eq + 1).trim()};
}

function cookieMatches(row: CookieRow, hostname: string, pathname: string): boolean {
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
	headers.set("cookie", existing ? `${existing}; ${extra}` : extra);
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
