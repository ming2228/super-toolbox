import assert from "node:assert/strict";
import test from "node:test";
import {createRemoteHover, remoteDdlReference} from "./remoteHover.ts";
import type {DatabaseDdlReference} from "../../../../shared/databaseManager.ts";

function fixture(t: import("node:test").TestContext) {
	let account = "first";
	Object.assign(globalThis, {window: {sessionStorage: {getItem: () => account}}});
	t.after(() => Reflect.deleteProperty(globalThis, "window"));
	const calls: unknown[] = [];
	let denied = false;
	const ok = <T>(result: T) => ({code: 200, success: true as const, message: "success", result});
	const lookup = createRemoteHover({
		async sqlHover(id, input) { calls.push(["fallback", id, input]); return ok(null); },
		async columnDdl(id, input) {
			calls.push(["column", id, input]);
			if (denied) return {code: 403, message: "denied", success: false};
			return ok({kind: "column" as const, target: {connectionId: id, database: input.database, table: input.table},
				tableKind: "table" as const, column: {name: input.column, type: "int", nullable: false, defaultValue: null, comment: "", extra: ""}});
		},
		async ddlDefinition(target) {
			calls.push(["table", target]);
			return ok({kind: "table" as const, target, sql: "CREATE TABLE ..."});
		}
	});
	const hover = (text: string, input: Partial<DatabaseDdlReference> = {}, id = "db", signal = new AbortController().signal) =>
		lookup(id, {sql: text.replace("|", ""), position: text.indexOf("|"), database: "shop", ...input}, signal);
	return {calls, hover, switchAccount() { account = "second"; }, deny() { denied = true; }};
}

test("qualified references send only metadata, alias hover is local and cache hits remap UTF-16 positions", async t => {
	const {calls, hover} = fixture(t);
	const sql = "SELECT u.name, o.amount FROM users u LEFT JOIN orders o ON u.id=o.user_id WHERE o.amount > 100;";
	const alias = await hover(sql.replace("u.name", "|u.name"));
	assert.deepEqual(alias.result, {from: 7, to: 8, kind: "alias", aliasKind: "table", name: "u", sql: "users"});
	assert.equal((await hover(sql.replace("users u", "users |u"))).result?.kind, "alias");
	assert.equal((await hover("SELECT * FROM users WHERE id='priv|ate'")).result, null);
	assert.deepEqual(calls, []);
	assert.equal((await hover(sql.replace("name", "na|me"))).result?.kind, "column");
	const edited = "/* 😀 */ SELECT u.`na|me` FROM users AS u WHERE u.id='private'";
	const result = (await hover(edited)).result;
	assert.equal(result?.from, edited.indexOf("`"));
	assert.equal(result?.to, edited.indexOf("`") + 6);
	assert.deepEqual(calls, [["column", "db", {database: "shop", table: "users", column: "name"}]]);
	assert.equal((await hover("SELECT * FROM arch.ite|ms")).result?.kind, "table");
	assert.equal((await hover("SELECT * FROM |arch.items AS x")).result?.kind, "table");
	assert.deepEqual(calls[1], ["table", {connectionId: "db", database: "arch", table: "items"}]);
	assert.equal(calls.length, 2);
});

test("never guess shadowing, temporary tables, incomplete grammar or ambiguous references", async t => {
	const {calls, hover} = fixture(t);
	for (const sql of [
		"select |id from a join b on a.x=b.x",
		"select t.|name from (select * from items) t",
		"WITH items AS (SELECT 1) SELECT * FROM it|ems",
		"SELECT u.|name FROM users U",
		"SELECT * FROM users; SELECT * FROM ite|ms",
		"SELECT * FROM ite|ms WHERE",
		"SELECT * FROM `ite|ms",
		"SELECT * FROM it|ems /*! JOIN x */"
	]) {
		await hover(sql);
		assert.deepEqual(calls.pop(), ["fallback", "db", {sql: sql.replace("|", ""), position: sql.indexOf("|"), database: "shop"}]);
	}
	const sql = "SELECT |id FROM items";
	await hover(sql);
	await hover(sql, {session: "active"});
	await hover(sql);
	assert.deepEqual(calls.map(c => (c as string[])[0]), ["column","fallback","column"]);
});

test("cache is short lived and cannot cross account, connection, database or console boundaries", async t => {
	t.mock.timers.enable({apis: ["Date"], now: 1000});
	const {hover, calls, switchAccount} = fixture(t);
	const sql = "SELECT |id FROM items";
	await hover(sql);
	await hover(sql, {database: "other"});
	await hover(sql, {}, "other");
	await hover(sql);
	assert.equal(calls.length, 3);
	t.mock.timers.tick(5100);
	await hover(sql);
	switchAccount();
	await hover(sql);
	assert.equal(calls.length, 5);
});

test("denials and aborted requests never populate the metadata cache or trigger SQL resubmission", async t => {
	const {calls, hover, deny} = fixture(t);
	const sql = "SELECT |id FROM items";
	const controller = new AbortController();
	const pending = hover(sql, {}, "db", controller.signal);
	controller.abort();
	assert.equal((await pending).result, null);
	deny();
	assert.equal((await hover(sql)).code, 403);
	assert.equal((await hover(sql)).code, 403);
	assert.deepEqual(calls.map(c => (c as string[])[0]), ["column", "column", "column"]);
});

test("navigation revalidates real table references, not aliases or field qualifiers, and preserves session requests", async () => {
	const calls: unknown[] = [];
	const open = (text: string, session?: string) => remoteDdlReference({
		async ddlDefinition(target) {
			calls.push(target);
			return {success: true, code: 200, message: "success", result: {kind: "view", target, sql: "create view ..."}};
		},
		async ddlReference(_id, input) {
			calls.push(input);
			return {success: true, code: 200, message: "success", result: {definition: null, sessionDisconnected: true}};
		}
	}, "db", {sql: text.replace("|", ""), position: text.indexOf("|"), database: "shop", session});
	assert.equal((await open("SELECT |items.title FROM items")).result?.definition, null);
	assert.equal((await open("SELECT u.title FROM items |u")).result?.definition, null);
	assert.equal((await open("SELECT u.title FROM archive.|items u WHERE u.id = 42")).result?.definition?.kind, "view");
	assert.deepEqual(calls, [{connectionId: "db", database: "archive", table: "items"}]);
	assert.equal((await open("SELECT * FROM |items", "running")).result?.sessionDisconnected, true);
	assert.equal(calls.length, 2);
});
