import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {IncomingMessage} from "node:http";
import {apiProxy} from "./vite.proxy.ts";

function request(method: string, url: string, accept: string): IncomingMessage {
	return {method, url, headers: {accept}} as IncomingMessage;
}

it("serves the AI page on navigation and proxies AI actions", async () => {
	const proxy = apiProxy();
	assert.equal(proxy.bypass(request("GET", "/ai", "text/html")), "/index.html");
	assert.equal(proxy.bypass(request("POST", "/ai", "application/json")), undefined);
	const config = (await import("./vite.config.ts")).default;
	assert.ok(config.server?.proxy && "/ai" in config.server.proxy);
});

describe("git page and API share /git", () => {
	it("keeps the browser on the SPA and proxies repository API calls", async () => {
		const proxy = apiProxy();
		const page = proxy.bypass?.(
			request("GET", "/git", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
			{} as never,
			{} as never
		);
		assert.equal(page, "/index.html");

		const repos = proxy.bypass?.(
			request("GET", "/git/repos", "application/json, text/plain, */*"),
			{} as never,
			{} as never
		);
		assert.equal(repos, undefined);

		const config = (await import("./vite.config.ts")).default;
		const table = config.server?.proxy;
		assert.ok(table && "/git" in table);
	});
});
