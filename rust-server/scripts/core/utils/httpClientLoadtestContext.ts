import {cookieMatches, listCookies, parseSetCookiePair} from "./httpClientCookie.js";
import {getVaultDb} from "./vaultDb.js";

export type MemoryCookie = {name: string; value: string; domain: string; path: string};

export class MemoryCookieJar {
	#cookies: MemoryCookie[];

	private constructor(cookies: MemoryCookie[]) {
		this.#cookies = cookies.map((c) => ({...c}));
	}

	static fromEnvironment(environmentId: string | null): MemoryCookieJar {
		if (environmentId === null) return new MemoryCookieJar([]);
		const env = getVaultDb()
			.prepare(`SELECT cookie_auto FROM http_environment WHERE id = ?`)
			.get(environmentId) as {cookie_auto: number} | undefined;
		if (!env || env.cookie_auto !== 1) return new MemoryCookieJar([]);
		return new MemoryCookieJar(
			listCookies(environmentId).map(({name, value, domain, path}) => ({name, value, domain, path}))
		);
	}

	clone(): MemoryCookieJar {
		return new MemoryCookieJar(this.#cookies);
	}

	apply(url: string, headers: Headers): void {
		const parsed = new URL(url);
		const pairs = this.#cookies
			.filter((row) => cookieMatches(row, parsed.hostname, parsed.pathname))
			.map((row) => `${row.name}=${row.value}`);
		if (pairs.length === 0) return;
		const extra = pairs.join("; ");
		const existing = headers.get("cookie");
		headers.set("cookie", existing ? `${existing}; ${extra}` : extra);
	}

	store(url: string, setCookieHeaders: string[]): void {
		const hostname = new URL(url).hostname;
		for (const header of setCookieHeaders) {
			const pair = parseSetCookiePair(header);
			if (!pair) continue;
			const next: MemoryCookie = {name: pair.name, value: pair.value, domain: hostname, path: "/"};
			const idx = this.#cookies.findIndex(
				(c) => c.name === next.name && c.domain === next.domain && c.path === next.path
			);
			if (idx >= 0) this.#cookies[idx] = next;
			else this.#cookies.push(next);
		}
	}

	snapshot(): MemoryCookie[] {
		return this.#cookies.map((c) => ({...c}));
	}
}
