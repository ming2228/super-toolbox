import assert from "node:assert/strict";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {createServer} from "../src/app.js";
import {closeVaultDb} from "../src/utils/vaultDb.js";

test("the desktop service serves the built page only to the App, with separate MCP authorization", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "node-tools-desktop-"));
	t.after(async () => {
		closeVaultDb();
		delete process.env.SQLITE_DIR;
		await rm(directory, {recursive: true, force: true});
	});
	process.env.SQLITE_DIR = join(directory, "sqlite");
	await writeFile(join(directory, "index.html"), "<!doctype html><title>Desktop fixture</title>");
	const token = "desktop-fixture";
	const port = 31987;
	const server = await createServer({clientDist: directory, desktop: {port, token}});
	t.after(() => server.close());
	const host = `127.0.0.1:${port}`;
	const headers = {host, "x-node-tools-desktop": token};

	const page = await server.inject({url: "/http-client", headers: {...headers, accept: "text/html"}});
	assert.equal(page.statusCode, 200);
	assert.match(page.body, /Desktop fixture/);
	assert.equal((await server.inject({url: "/vault/status", headers: {host}})).statusCode, 403);
	assert.equal((await server.inject({
		url: "/vault/status", headers: {...headers, origin: "https://example.invalid"}
	})).statusCode, 403);
	assert.equal((await server.inject({
		url: "/vault/status", headers: {...headers, "sec-fetch-site": "same-site"}
	})).statusCode, 403);
	assert.equal((await server.inject({url: "/vault/status", headers})).json().code, 200);

	const mcp = await server.inject({url: "/mcp", headers: {host}});
	assert.equal(mcp.statusCode, 401);
	assert.match(mcp.headers["www-authenticate"] ?? "", /^Bearer/);
});
