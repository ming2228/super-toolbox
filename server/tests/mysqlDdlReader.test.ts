import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {setTimeout} from "node:timers/promises";
import type {Connection} from "mysql2/promise";
import {ddlColumn, MysqlDdlReader} from "../src/utils/mysqlDdlReader.js";
import {ServerCache} from "../src/utils/serverCache.js";
import {closeVaultDb} from "../src/utils/vaultDb.js";

test("shares a serial DDL connection, coalesces misses and replaces a definition on refresh", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "node-tools-ddl-reader-"));
	const previous = process.env.SQLITE_DIR;
	process.env.SQLITE_DIR = directory;
	t.after(async () => {
		closeVaultDb();
		if (previous === undefined) delete process.env.SQLITE_DIR;
		else process.env.SQLITE_DIR = previous;
		await rm(directory, {recursive: true, force: true});
	});

	let connected = 0;
	let definitions = 0;
	let running = 0;
	let peak = 0;
	let columnType = "bigint";
	let failDefinition = false;
	const reader = new MysqlDdlReader(new ServerCache({file: ":memory:"}), async () => {
		connected++;
		return Object.assign(new EventEmitter(), {
			destroy() {},
			async query({sql}: {sql: string}, values?: string[]) {
				peak = Math.max(peak, ++running);
				try {
					await setTimeout(2);
					if (sql.startsWith("SELECT DATABASE()")) return [[{caseMode: 1, sqlMode: "", db: null}]];
					if (sql.startsWith("SHOW CREATE TABLE")) {
						definitions++;
						if (failDefinition) throw new Error("fixture lookup failed");
						return [[{"Create Table": `CREATE TABLE fixture (\`id\` ${columnType} NOT NULL)`}]];
					}
					if (sql.startsWith("SHOW FULL COLUMNS")) return [[{Field: "id", Type: columnType, Null: "NO"}]];
					if (sql.includes("INFORMATION_SCHEMA.TABLES")) return [[{db: values?.[0], name: values?.[1], comment: ""}]];
					if (sql.includes("INFORMATION_SCHEMA.STATISTICS")) return [[{name: "PRIMARY"}]];
					assert.fail(`Unexpected DDL lookup: ${sql}`);
				} finally {running--;}
			}
		}) as unknown as Connection;
	});
	t.after(() => reader.close());
	const login = {host: "127.0.0.1", port: 3306, user: "fixture", password: ""};
	const orders = {connectionId: "fixture", database: "App", table: "Orders"};
	const customers = {...orders, table: "Customers"};
	const [first, second] = await Promise.all([reader.read(orders, login), reader.read({...orders, table: "orders"}, login), reader.read(customers, login)]);
	assert.deepEqual(first, second);
	assert.equal(connected, 1);
	assert.equal(peak, 1);
	assert.equal(definitions, 2);
	assert.equal(ddlColumn(first, "ID")?.sql, "`id` bigint NOT NULL");
	columnType = "varchar(20)";
	assert.equal(ddlColumn(await reader.read(orders, login), "id")?.column.type, "bigint");
	assert.equal(ddlColumn(await reader.read(orders, login, true), "id")?.column.type, "varchar(20)");
	assert.equal(definitions, 3);
	failDefinition = true;
	await assert.rejects(reader.read(orders, login, true));
	assert.equal(ddlColumn(await reader.read(orders, login), "id")?.column.type, "varchar(20)");
	failDefinition = false;
	reader.invalidate("fixture");
	await reader.read(orders, login);
	assert.equal(definitions, 5);
});
