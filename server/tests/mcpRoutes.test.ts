import assert from "node:assert/strict";
import {mkdtemp, mkdir, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, test} from "node:test";
import Fastify, {type FastifyInstance} from "fastify";
import mysql, {type RowDataPacket} from "mysql2/promise";
import {databaseManagerRoutes} from "../src/routes/databaseManager.js";
import {mcpRoutes} from "../src/routes/mcp.js";
import {mcpSettingsRoutes} from "../src/routes/mcpSettings.js";
import {mysqlConnRoutes} from "../src/routes/mysqlConn.js";
import {vaultRoutes} from "../src/routes/vault.js";
import {createCollection, createRequest, createRequestCase, getRequest, listSendLogs} from "../src/utils/httpClientStore.js";
import {inputFromSaved, sendHttp} from "../src/utils/httpClientSend.js";
import {rejectMcpDatabaseHttp} from "../src/utils/mcpDatabaseHttp.js";
import {createMysqlConn} from "../src/utils/mysqlConnStore.js";
import {closeVaultDb, getVaultDb} from "../src/utils/vaultDb.js";
import {resetToDefaultKey, setUserKey} from "../src/utils/vaultService.js";
import {clearVaultSession, resetUnlockFailures} from "../src/utils/vaultSession.js";
import type {McpKeyInfo, McpPermission} from "../../shared/mcpPermissions.js";

const vaultPassword = "fixture-mcp-key";
let directory: string;
let app: FastifyInstance;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "node-tools-mcp-"));
	process.env.SQLITE_DIR = directory;
	app = Fastify();
	app.addHook("onRequest", rejectMcpDatabaseHttp);
	await app.register(vaultRoutes, {prefix: "/vault"});
	await app.register(mcpSettingsRoutes, {prefix: "/mcpSettings"});
	await app.register(databaseManagerRoutes, {prefix: "/databaseManager"});
	await app.register(mysqlConnRoutes, {prefix: "/mysqlConn"});
	await app.register(mcpRoutes);
	await app.ready();
});

afterEach(async () => {
	await app.close();
	clearVaultSession();
	resetUnlockFailures();
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	await rm(directory, {recursive: true, force: true});
});

async function unlockSettings() {
	setUserKey({key: vaultPassword, confirmKey: vaultPassword, idleTimeout: 30, idleUnit: "minutes"});
	clearVaultSession();
	const response = await app.inject({
		method: "POST", url: "/vault/unlock", payload: {key: vaultPassword, idleTimeout: 30, idleUnit: "minutes"}
	});
	assert.equal(response.json().code, 200, response.body);
	assert.match(String(response.headers["set-cookie"]), /Path=\/mcpSettings; HttpOnly; SameSite=Strict/);
	return {cookie: String(response.headers["set-cookie"]).split(";")[0]!, "x-node-tools-mcp-settings": "1"};
}

async function createKey(headers: Awaited<ReturnType<typeof unlockSettings>>, permissions: McpPermission[], name = "fixture") {
	const response = await app.inject({method: "POST", url: "/mcpSettings/keys", headers, payload: {name, permissions}});
	assert.equal(response.json().code, 200, response.body);
	return response.json().result as {token: string; key: McpKeyInfo};
}

function readRpc(response: Awaited<ReturnType<FastifyInstance["inject"]>>) {
	if (response.headers["content-type"]?.includes("text/event-stream")) {
		const message = response.body.split("\n").find((line) => line.startsWith("data: "));
		assert.ok(message, response.body);
		return JSON.parse(message.slice(6));
	}
	return response.json();
}

async function rpc(token: string, method: string, params: object = {}, moreHeaders: Record<string, string> = {}, remoteAddress?: string) {
	const response = await app.inject({
		method: "POST", url: "/mcp",
		remoteAddress,
		headers: {authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", ...moreHeaders},
		payload: {jsonrpc: "2.0", id: 1, method, params}
	});
	return {status: response.statusCode, body: readRpc(response)};
}

async function call(token: string, name: string, args: object = {}) {
	const {status, body} = await rpc(token, "tools/call", {name, arguments: args});
	assert.equal(status, 200, JSON.stringify(body));
	assert.ok(body.result, JSON.stringify(body));
	return body.result;
}

test("exposes MySQL tools only to database keys and checks all direct actions before connecting", async () => {
	const admin = await unlockSettings();
	const reader = await createKey(admin, ["database.read"], "reader");
	const unrelated = await createKey(admin, ["strings"], "unrelated");
	const listed = (await rpc(reader.token, "tools/list")).body.result.tools;
	assert.deepEqual(listed.map(({name}: {name: string}) => name).sort(),
		["mysql_close_session", "mysql_execute_sql", "mysql_list_connections", "mysql_query_results"]);
	assert.ok((await rpc(unrelated.token, "tools/list")).body.result.tools
		.every(({name}: {name: string}) => !name.startsWith("mysql_")));
	assert.deepEqual((await call(reader.token, "mysql_list_connections")).structuredContent,
		{connections: [], permissions: ["database.read"]});
	const refused = await call(reader.token, "mysql_execute_sql", {
		connectionId: "missing", sql: "SELECT 1; DELETE FROM fixture WHERE id = 42"
	});
	assert.equal(refused.isError, true);
	assert.match(refused.content[0].text, /第 2 条 SQL.*database\.delete/);
});

test("lists public MySQL settings and rejects MCP bearer access to configuration routes", async () => {
	const admin = await unlockSettings();
	const {token} = await createKey(admin, ["database.read"]);
	const profile = createMysqlConn({name: "Public connection", host: "mysql.example.test", port: 3306,
		user: "fixture-mysql-user", password: "fixture-mysql-password", sshSecret: "fixture-ssh-secret",
		transport: {tls: true, ca: "fixture-ca", serverPublicKey: "fixture-public-key",
			ssh: {host: "ssh.example.test", port: 22, user: "fixture-ssh-user", fingerprint: "fixture-fingerprint", auth: "key"}},
		settings: {readOnly: true, transaction: "manual", switchSchema: "disabled", databases: ["reporting"]}});
	const listed = await call(token, "mysql_list_connections");
	assert.deepEqual(listed.structuredContent, {connections: [{
		id: profile.id, name: profile.name, host: profile.host, port: profile.port, readOnly: true,
		transaction: "manual", switchSchema: "disabled", databases: ["reporting"], transport: {tls: true, ssh: true}
	}], permissions: ["database.read"]});
	assert.doesNotMatch(JSON.stringify(listed), /fixture-(?:mysql|ssh|ca|public-key|fingerprint)/);

	const headers = {authorization: `Bearer ${token}`, "x-node-tools-database": "1"};
	const routes = [
		{method: "GET", url: "/mysqlConn/" + profile.id + "/secrets"},
		{method: "PUT", url: "/mysqlConn/" + profile.id, payload: {conn: {name: "Changed"}}},
		{method: "PATCH", url: "/databaseManager/connections/" + profile.id, payload: {}}
	] as const;
	for (const route of routes) {
		const denied = await app.inject({...route, headers});
		assert.equal(denied.statusCode, 403);
		assert.doesNotMatch(denied.body, /fixture-mysql/);
	}
	assert.deepEqual((await call(token, "mysql_list_connections")).structuredContent, listed.structuredContent);
});

const mysqlFixturePort = Number(process.env.NODE_TOOLS_MCP_MYSQL_PORT);
test("enforces compound SQL, routines, temporary objects and session ownership against MySQL",
	{skip: !mysqlFixturePort, timeout: 45_000}, async () => {
		const password = process.env.NODE_TOOLS_MCP_MYSQL_PASSWORD ?? "";
		const serverPublicKey = process.env.NODE_TOOLS_MCP_MYSQL_PUBLIC_KEY;
		const mysqlFixture = await mysql.createConnection({host: "127.0.0.1", port: mysqlFixturePort, user: "root",
			password, serverPublicKey});
		const schema = "mcp_fixture_" + Date.now();
		const quoted = mysql.escapeId(schema, true);
		try {
			await mysqlFixture.query("CREATE DATABASE " + quoted);
			await mysqlFixture.query("USE " + quoted);
			await mysqlFixture.query("CREATE TABLE items (id INT PRIMARY KEY, amount INT)");
			await mysqlFixture.query("CREATE TABLE rates (id INT PRIMARY KEY, amount INT)");
			await mysqlFixture.query("INSERT INTO items VALUES (1, 10), (2, 20)");
			await mysqlFixture.query("INSERT INTO rates VALUES (1, 40)");
			await mysqlFixture.query("CREATE FUNCTION delete_item() RETURNS INT MODIFIES SQL DATA SQL SECURITY INVOKER " +
				"BEGIN DELETE FROM items WHERE id = 2; RETURN 1; END");
			await mysqlFixture.query("CREATE VIEW indirect AS SELECT " + quoted + ".delete_item() AS result");
			const admin = await unlockSettings();
			const profile = createMysqlConn({name: "Isolated MySQL", host: "127.0.0.1", port: mysqlFixturePort,
				user: "root", password, transport: {serverPublicKey}});
			const read = await createKey(admin, ["database.read"], "read");
			const otherReader = await createKey(admin, ["database.read"], "other");
			const update = await createKey(admin, ["database.update"], "update");
			const insert = await createKey(admin, ["database.insert"], "insert");
			const del = await createKey(admin, ["database.delete"], "delete");
			const drop = await createKey(admin, ["database.drop"], "drop");
			const execute = (token: string, sql: string, sessionId?: string) =>
				call(token, "mysql_execute_sql", {connectionId: profile.id, database: schema, sql, sessionId});
			const success = async (...args: Parameters<typeof execute>) => {
				const result = await execute(...args);
				assert.equal(result.isError, undefined, JSON.stringify(result));
				assert.ok(result.structuredContent.results.every(({error}: {error?: string}) => !error), JSON.stringify(result));
				return result.structuredContent;
			};
			const denied = async (token: string, sql: string, permission: McpPermission) => {
				const result = await execute(token, sql);
				assert.equal(result.isError, true, JSON.stringify(result));
				assert.ok(result.content[0].text.includes(permission), JSON.stringify(result));
			};
			await success(update.token, "UPDATE items SET amount = 11 WHERE id = 1");
			await denied(update.token, "UPDATE items SET amount = 41 WHERE id = 1; SELECT * FROM rates", "database.read");
			await denied(update.token, "UPDATE items SET amount = (SELECT MAX(amount) FROM rates) WHERE id = 1", "database.read");
			await denied(insert.token, "INSERT INTO items SELECT * FROM rates", "database.read");
			await denied(read.token, "SELECT delete_item()", "database.delete");
			await denied(read.token, "SELECT * FROM indirect", "database.delete");
			const [rows] = await mysqlFixture.query<RowDataPacket[]>("SELECT amount FROM items ORDER BY id");
			assert.deepEqual(rows.map(({amount}) => amount), [11, 20]);

			const created = await success(read.token, "CREATE TEMPORARY TABLE items AS SELECT 123 AS amount");
			const selected = await success(read.token, "SELECT amount FROM items", created.sessionId);
			assert.deepEqual(selected.results[0].rows, [["123"]]);
			const foreignPage = await call(otherReader.token, "mysql_query_results", {
				connectionId: profile.id, sessionId: created.sessionId, batchId: selected.batchId, index: 0
			});
			assert.equal(foreignPage.isError, true);
			await denied(read.token, "DROP TABLE items", "database.drop");
			await success(read.token, "DROP TEMPORARY TABLE items", created.sessionId);
			assert.deepEqual((await success(read.token, "SELECT amount FROM items WHERE id = 1", created.sessionId)).results[0].rows, [["11"]]);

			const routine = await success(update.token,
				"CREATE PROCEDURE calculate(IN n INT) BEGIN DECLARE total INT; SET total = n + 1; SELECT total; END");
			assert.deepEqual((await success(update.token, "CALL calculate(4)", routine.sessionId)).results[0].rows, [["5"]]);
			await denied(otherReader.token, "DROP PROCEDURE calculate", "database.drop");
			await success(update.token, "DROP PROCEDURE calculate", routine.sessionId);
			const functions = await success(read.token,
				"CREATE FUNCTION add_one(n INT) RETURNS INT DETERMINISTIC NO SQL RETURN n+1; SELECT add_one(4)");
			assert.deepEqual(functions.results[1].rows, [["5"]]);
			await success(read.token, "DROP FUNCTION add_one", functions.sessionId);

			const [preserved] = await mysqlFixture.query<RowDataPacket[]>("SELECT id FROM items ORDER BY id");
			assert.deepEqual(preserved.map(({id}) => id), [1, 2]);
			await success(del.token, "DELETE FROM items WHERE id = 2");
			await success(drop.token, "DROP TABLE rates");
			await app.inject({method: "PATCH", url: "/mcpSettings/keys/" + read.key.id, headers: admin,
				payload: {permissions: ["database.update"]}});
			assert.equal((await execute(read.token, "SELECT 1", created.sessionId)).isError, true);
		} finally {
			await mysqlFixture.query("DROP DATABASE IF EXISTS " + quoted);
			await mysqlFixture.end();
		}
	});

test("keeps MySQL name matching and cached sessions consistent with the connected instance",
	{skip: !mysqlFixturePort, timeout: 45_000}, async () => {
		const login = {host: "127.0.0.1", port: mysqlFixturePort, user: "root",
			password: process.env.NODE_TOOLS_MCP_MYSQL_PASSWORD ?? ""};
		const serverPublicKey = process.env.NODE_TOOLS_MCP_MYSQL_PUBLIC_KEY;
		const fixture = await mysql.createConnection({...login, serverPublicKey});
		const schema = "McpReview_" + Date.now();
		const qualified = (database: string, object: string) =>
			mysql.escapeId(database, true) + "." + mysql.escapeId(object, true);
		const quote = mysql.escapeId(schema, true);
		try {
			await fixture.query("CREATE DATABASE " + quote);
			await fixture.query("CREATE PROCEDURE " + qualified(schema, "Report") +
				"() SQL SECURITY INVOKER SELECT 42 AS n");
			await fixture.query("CREATE VIEW " + qualified(schema, "ReportView") + " AS SELECT 42 AS n");
			const [[{mode}]] = await fixture.query<RowDataPacket[]>("SELECT @@lower_case_table_names AS mode");
			const admin = await unlockSettings();
			const reader = await createKey(admin, ["database.read"], "reader");
			const writer = await createKey(admin, ["database.update"], "writer");
			const connection = {...login, transport: {serverPublicKey}};
			const profile = createMysqlConn({...connection, name: "Main MySQL"});
			const other = createMysqlConn({...connection, name: "Other MySQL"});
			const rejectedLogin = createMysqlConn({...connection, name: "Invalid MySQL",
				user: "fixture-invalid-login", password: "fixture-invalid-password"});
			const execute = (sql: string, connectionId = profile.id, sessionId?: string, token = reader.token) =>
				call(token, "mysql_execute_sql", {connectionId, sql, sessionId});
			const query = async (sql: string, connectionId = profile.id) => {
				const result = await execute(sql, connectionId);
				assert.equal(result.isError, undefined, JSON.stringify(result));
				assert.equal(result.structuredContent.results[0].error, undefined, JSON.stringify(result));
				return result.structuredContent;
			};
			const page = (connectionId: string, result: {sessionId: string; batchId: string}) =>
				call(reader.token, "mysql_query_results", {connectionId, sessionId: result.sessionId, batchId: result.batchId, index: 0});

			const refusedLogin = await execute("SELECT 1", rejectedLogin.id);
			assert.equal(refusedLogin.isError, true);
			assert.match(refusedLogin.content[0].text, serverPublicKey?.startsWith("-----BEGIN")
				? /ER_ACCESS_DENIED_ERROR:.*\[REDACTED\].*using password/i
				: /ER_ACCESS_DENIED_ERROR|PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED|ERR_OSSL_UNSUPPORTED/);
			assert.doesNotMatch(JSON.stringify(refusedLogin), /fixture-invalid-/);

			const missingTable = await execute("SELECT * FROM " + qualified(schema, "MissingReport"));
			assert.match(missingTable.structuredContent.results[0].error, /ER_NO_SUCH_TABLE:.*MissingReport/i);

			assert.deepEqual((await query("WITH demo AS (SELECT 1 AS n) SELECT n FROM demo")).results[0].rows, [["1"]]);
			assert.deepEqual((await query("WITH demo AS (SELECT n FROM " + qualified(schema, "ReportView") +
				") SELECT n FROM demo")).results[0].rows, [["42"]]);
			const requiresRead = await execute("WITH demo AS (SELECT n FROM " + qualified(schema, "ReportView") +
				") SELECT n FROM demo", profile.id, undefined, writer.token);
			assert.equal(requiresRead.isError, true);
			assert.match(requiresRead.content[0].text, /database\.read/);
			assert.deepEqual((await query("CALL " + qualified(schema, "Report") + "()")).results[0].rows, [["42"]]);
			if (Number(mode) !== 0) {
				assert.deepEqual((await query("CALL " + qualified(schema.toLowerCase(), "report") + "()")).results[0].rows, [["42"]]);
				assert.deepEqual((await query("SELECT n FROM " + qualified(schema.toLowerCase(), "reportview"))).results[0].rows, [["42"]]);
				assert.deepEqual((await query("WITH Demo AS (SELECT 1 AS n) SELECT n FROM demo")).results[0].rows, [["1"]]);
			}

			const old = await query("SELECT 1");
			const unrelated = await query("SELECT 2", other.id);
			assert.deepEqual((await page(profile.id, old)).structuredContent.rows, [["1"]]);
			const webSession = "a".repeat(32);
			const webConnection = "/databaseManager/connections/" + profile.id;
			const web = await app.inject({method: "POST", url: webConnection + "/query",
				headers: {"x-node-tools-database": "1"}, payload: {session: webSession, sql: "SELECT 3"}});
			assert.equal(web.json().code, 200, web.body);
			const webPage = {method: "GET" as const, url: webConnection + "/query/results/" + web.json().result.batchId,
				query: {session: webSession, index: 0, page: 1, size: 25}};
			const initialWebPage = await app.inject(webPage);
			assert.equal(initialWebPage.json().code, 200, initialWebPage.body);

			const updated = await app.inject({method: "PUT", url: "/mysqlConn/" + profile.id,
				payload: {conn: {name: "Updated MySQL"}}});
			assert.equal(updated.json().code, 200);
			assert.equal((await page(profile.id, old)).isError, true);
			assert.equal((await execute("SELECT 1", profile.id, old.sessionId)).isError, true);
			assert.equal((await app.inject(webPage)).json().code, 404);

			const current = await query("SELECT 4");
			assert.deepEqual((await page(profile.id, current)).structuredContent.rows, [["4"]]);
			const removed = await app.inject({method: "DELETE", url: webConnection, headers: {"x-node-tools-database": "1"}});
			assert.equal(removed.json().code, 200);
			assert.equal((await page(profile.id, current)).isError, true);
			assert.equal((await execute("SELECT 1", profile.id, current.sessionId)).isError, true);
			assert.deepEqual((await page(other.id, unrelated)).structuredContent.rows, [["2"]]);
		} finally {
			await fixture.query("DROP DATABASE IF EXISTS " + quote);
			await fixture.end();
		}
	});

test("requires a Vault password to administer multiple hashed keys and enforces revocation", async () => {
	const locked = await app.inject({url: "/mcpSettings/"});
	assert.equal(locked.json().code, 403);
	const admin = await unlockSettings();
	assert.equal((await app.inject({url: "/mcpSettings/"})).json().code, 403);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 200);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 200);
	const crossOrigin = await app.inject({url: "/mcpSettings/", headers: {...admin, "sec-fetch-site": "same-site"}});
	assert.equal(crossOrigin.json().code, 403);
	const first = await createKey(admin, ["strings"], "first");
	const second = await createKey(admin, ["logs.read"], "second");
	const list = await app.inject({url: "/mcpSettings/", headers: admin});
	assert.equal(list.json().result.keys.length, 2);
	assert.ok(list.json().result.addresses.every((url: string) => /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/mcp$/.test(url)));
	assert.ok(!list.body.includes(first.token));
	const rows = getVaultDb().prepare("SELECT token_hash FROM mcp_key").all();
	assert.ok(!JSON.stringify(rows).includes(first.token));

	const handshake = await rpc(first.token, "initialize", {
		protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {name: "fixture", version: "1"}
	});
	assert.equal(handshake.status, 200);
	assert.equal(handshake.body.result.serverInfo.name, "node-tools");
	const listed = (await rpc(first.token, "tools/list")).body.result.tools;
	assert.ok(listed.every(({name}: {name: string}) => name.startsWith("string_")));
	assert.ok(listed.some(({name}: {name: string}) => name === "string_json_format"));
	assert.deepEqual((await call(first.token, "string_json_format", {input: '{"a": 1}', space: 0})).structuredContent, {text: '{"a":1}'});
	assert.equal((await call(first.token, "string_json_format", {input: "invalid"})).isError, true);
	assert.equal((await rpc(first.token, "tools/call", {name: "log_list_directories", arguments: {}})).body.error.code, -32602);
	assert.equal((await rpc(first.token, "tools/list", {}, {host: "untrusted.invalid"})).status, 403);
	assert.equal((await rpc(first.token, "tools/list", {}, {origin: "https://untrusted.invalid"})).status, 403);

	const keyUrl = `/mcpSettings/keys/${first.key.id}`;
	await app.inject({method: "PATCH", url: keyUrl, headers: admin, payload: {enabled: false}});
	assert.equal((await rpc(first.token, "tools/list")).status, 401);
	assert.equal((await rpc(second.token, "tools/list")).status, 200);
	await app.inject({method: "PATCH", url: keyUrl, headers: admin, payload: {enabled: true}});
	assert.equal((await rpc(first.token, "tools/list")).status, 200);
	await app.inject({method: "DELETE", url: keyUrl, headers: admin});
	assert.equal((await rpc(first.token, "tools/list")).status, 401);
	resetToDefaultKey({oldKey: vaultPassword});
	assert.equal((await rpc(second.token, "tools/list")).status, 401);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 403);
});

test("shares the Vault browser session across reloads and revokes it when Vault locks or expires", async () => {
	const admin = await unlockSettings();
	const first = (await app.inject({url: "/mcpSettings/", headers: admin})).json().result.vaultRemainingMs;
	const originalClock = Date.now;
	Date.now = () => originalClock() + 1000;
	try {
		const second = (await app.inject({url: "/mcpSettings/", headers: admin})).json().result.vaultRemainingMs;
		assert.ok(second <= first - 1000, "reading the page does not keep Vault unlocked");
	} finally {
		Date.now = originalClock;
	}
	const noWriteHeader = await app.inject({method: "POST", url: "/mcpSettings/keys",
		headers: {cookie: admin.cookie}, payload: {name: "fixture", permissions: ["strings"]}});
	assert.equal(noWriteHeader.json().code, 403);

	const lock = await app.inject({method: "POST", url: "/vault/lock"});
	assert.match(String(lock.headers["set-cookie"]), /Max-Age=0/);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 403);

	const next = await app.inject({method: "POST", url: "/vault/unlock",
		payload: {key: vaultPassword, idleTimeout: 1, idleUnit: "minutes"}});
	assert.equal(next.json().code, 200);
	const headers = {cookie: String(next.headers["set-cookie"]).split(";")[0]!};
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 403);
	const data = (await app.inject({url: "/mcpSettings/", headers})).json().result;
	assert.ok(data.vaultRemainingMs > 0);
	const realNow = Date.now;
	Date.now = () => realNow() + data.vaultRemainingMs + 50;
	try {
		assert.equal((await app.inject({url: "/mcpSettings/", headers})).json().code, 403);
	} finally {
		Date.now = realNow;
	}
});

test("returns the token at creation, stores only its hash and preserves authentication after Vault key changes", async () => {
	const admin = await unlockSettings();
	const created = await createKey(admin, ["strings"]);
	const keyUrl = `/mcpSettings/keys/${created.key.id}`;
	const stored = () => getVaultDb().prepare("SELECT token_hash, token_enc FROM mcp_key WHERE id = ?")
		.get(created.key.id) as {token_hash: string; token_enc: null};
	const before = stored();
	assert.match(before.token_hash, /^[a-f0-9]{64}$/);
	assert.equal(before.token_enc, null);
	assert.equal((await app.inject({method: "POST", url: keyUrl + "/copy", headers: admin})).statusCode, 404);
	const list = await app.inject({url: "/mcpSettings/", headers: admin});
	assert.equal(list.json().result.keys[0].id, created.key.id);
	assert.ok(!list.body.includes(created.token) && !list.body.includes(before.token_hash));

	const replacement = "fixture-next-vault-key";
	const changed = await app.inject({method: "POST", url: "/vault/modify-key", payload: {
		oldKey: vaultPassword, newKey: replacement, confirmNewKey: replacement
	}});
	assert.equal(changed.json().code, 200);
	assert.deepEqual(stored(), before);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 403);
	const nextAdmin = {...admin, cookie: String(changed.headers["set-cookie"]).split(";")[0]!};
	assert.equal((await app.inject({url: "/mcpSettings/", headers: nextAdmin})).json().code, 200);
	await app.inject({method: "POST", url: "/vault/lock"});
	assert.equal((await rpc(created.token, "tools/list")).status, 200);
});

test("upgrades the old SQLite schema and updates permissions independently of key state and token", async () => {
	const admin = await unlockSettings();
	const created = await createKey(admin, ["strings"], "legacy");
	getVaultDb().exec("ALTER TABLE mcp_key DROP COLUMN token_enc");
	closeVaultDb();
	const {key, token} = created;
	const keyUrl = `/mcpSettings/keys/${key.id}`;
	const patch = (payload: object, headers: Record<string, string> = admin) =>
		app.inject({method: "PATCH", url: keyUrl, headers, payload});
	const listed = (await app.inject({url: "/mcpSettings/", headers: admin})).json().result.keys[0];
	assert.equal(listed.id, key.id);
	assert.equal((await patch({permissions: ["logs.read"]}, {})).json().code, 403);
	assert.equal((await patch({permissions: []})).json().code, 400);
	assert.equal((await patch({permissions: ["unknown"]})).json().code, 400);
	assert.equal((await call(token, "string_json_format", {input: "{}"})).isError, undefined);

	assert.equal((await patch({permissions: ["logs.read"]})).json().code, 200);
	const tools = (await rpc(token, "tools/list")).body.result.tools;
	assert.ok(tools.length > 0 && tools.every(({name}: {name: string}) => name.startsWith("log_")));
	assert.equal((await rpc(token, "tools/call", {name: "string_json_format", arguments: {input: "{}"}})).body.error.code, -32602);
	assert.deepEqual((await call(token, "log_list_directories")).structuredContent, {directories: []});

	assert.equal((await patch({enabled: false})).json().code, 200);
	assert.equal((await patch({permissions: ["strings"]})).json().code, 200);
	assert.equal((await rpc(token, "tools/list")).status, 401);
	assert.equal((await patch({enabled: true})).json().code, 200);
	assert.equal((await rpc(token, "tools/list")).status, 200);
	const fresh = await createKey(admin, ["strings"], "fresh");
	assert.equal((await rpc(fresh.token, "tools/list")).status, 200);
});

test("searches, reads, and time-locates logs inside the authorized directory", async () => {
	const root = join(await realpath(directory), "logs");
	await mkdir(root);
	await writeFile(join(root, "server.log"),
		"2026-12-03 09:55:00 ERROR alpha\r\n2026-12-03 10:01:00 INFO [literal]\r\n2026-12-03 11:00:00 ERROR beta");
	await writeFile(join(directory, "outside.log"), "outside");
	await symlink(join(directory, "outside.log"), join(root, "outside.log"), "file");
	const admin = await unlockSettings();
	const dirs = await app.inject({
		method: "PUT", url: "/mcpSettings/log-directories", headers: admin, payload: {paths: [root]}
	});
	assert.equal(dirs.json().code, 200);
	const directoryId = dirs.json().result[0].id;
	const {token} = await createKey(admin, ["logs.read"]);
	assert.deepEqual((await call(token, "log_list_files", {directoryId})).structuredContent.files, ["server.log"]);
	const matches = (await call(token, "log_search", {directoryId, query: "error", regex: false})).structuredContent.matches;
	assert.deepEqual(matches.map(({line}: {line: number}) => line), [1, 3]);
	assert.equal((await call(token, "log_search", {directoryId, query: "[literal]"})).structuredContent.matches.length, 1);
	const near = (await call(token, "log_locate_time", {directoryId, time: "2026/12/03 10:00"})).structuredContent.matches;
	assert.deepEqual(near.map(({line}: {line: number}) => line), [2, 1]);
	assert.equal((await call(token, "log_locate_time", {directoryId, time: "2026-12-03", rangeMinutes: 0})).structuredContent.matches.length, 3);
	const context = (await call(token, "log_read_lines", {directoryId, path: "server.log", startLine: 2, lineCount: 1})).structuredContent.lines;
	assert.deepEqual(context, [{line: 2, text: "2026-12-03 10:01:00 INFO [literal]", truncated: false}]);
	for (const path of ["../outside.log", "outside.log"]) {
		assert.equal((await call(token, "log_read_lines", {directoryId, path, startLine: 1})).isError, true);
	}
});

test("validates Redis batch permissions before connecting to Redis", async () => {
	const admin = await unlockSettings();
	const {token} = await createKey(admin, ["redis.write"]);
	const denied = await call(token, "redis_batch", {
		targets: [{connectionId: "unused", db: 1}], deletes: ["demo"], writes: []
	});
	assert.equal(denied.isError, true);
	assert.match(denied.content[0].text, /权限/);
	const listed = (await rpc(token, "tools/list")).body.result.tools;
	assert.ok(listed.some(({name}: {name: string}) => name === "redis_batch"));
	assert.ok(!listed.some(({name}: {name: string}) => name === "redis_delete_key"));
});

test("executes a stored HTTP case and records its result without changing the request", async () => {
	const admin = await unlockSettings();
	const {token} = await createKey(admin, ["http.execute", "http.read"]);
	const upstream = Fastify();
	upstream.get("/fixture", async (request, reply) => reply.code(201).send({query: request.query}));
	let configurationRequests = 0;
	upstream.get("/mysqlConn/list", async () => {
		configurationRequests++;
		return {label: "protected fixture"};
	});
	upstream.get("/redirect-fixture", (_request, reply) => reply.redirect("/mysqlConn/list"));
	const address = await upstream.listen({host: "127.0.0.1", port: 0});
	try {
		const collection = createCollection("fixture");
		const request = createRequest({collectionId: collection.id, folderId: null,
			name: "fixture", method: "GET", url: `${address}/fixture`});
		const before = getRequest(request.id);
		const testCase = createRequestCase({requestId: request.id, name: "case fixture"});
		const sentRequest = await call(token, "http_send_saved", {requestId: request.id});
		assert.equal(sentRequest.structuredContent.response.status, 201);
		const sent = await call(token, "http_send_saved", {requestId: request.id, caseId: testCase.id});
		assert.equal(sent.structuredContent.response.status, 201);
		assert.deepEqual(getRequest(request.id), before);
		assert.equal(listSendLogs().length, 2);
		const latest = await call(token, "http_latest_response", {requestId: request.id, caseId: testCase.id});
		assert.equal(latest.structuredContent.response.status, 201);
		const publicSend = await rpc(token, "tools/call", {
			name: "http_send_saved", arguments: {requestId: request.id}
		}, {}, "198.51.100.7");
		assert.equal(publicSend.body.result.isError, true);
		assert.match(publicSend.body.result.content[0].text, /无法通过服务端访问回环地址/);

		const management = createRequest({collectionId: collection.id, folderId: null,
			name: "protected HTTP fixture", method: "GET", url: `${address}/mysqlConn/list`});
		const redirected = createRequest({collectionId: collection.id, folderId: null,
			name: "redirect fixture", method: "GET", url: `${address}/redirect-fixture`});
		const nested = createRequest({collectionId: collection.id, folderId: null, name: "nested fixture", method: "GET",
			url: `${address}/fixture`, preOps: [{type: "sendRequest", requestId: management.id}]});
		for (const {id} of [management, redirected, nested]) {
			const blocked = await call(token, "http_send_saved", {requestId: id});
			assert.equal(blocked.isError, true);
			assert.match(blocked.content[0].text, /无权访问数据库配置管理接口/);
		}
		assert.equal(configurationRequests, 0);

		const manual = await sendHttp(inputFromSaved(redirected.id, null, null));
		assert.equal(manual.status, 200);
		assert.equal(configurationRequests, 1);
		const hidden = await call(token, "http_latest_response", {requestId: redirected.id});
		assert.equal(hidden.isError, true);
		assert.doesNotMatch(JSON.stringify(hidden), /protected fixture/);
	} finally {
		await upstream.close();
	}
});
