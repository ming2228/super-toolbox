import assert from "node:assert/strict";
import test from "node:test";
import {mysqlScope, type Catalogs} from "./mysqlScope.ts";

const catalogs: Catalogs = new Map([
	["app", new Map([["users", ["id", "name"]], ["items", ["sku", "price"]]])],
	["other", new Map([["users", ["external_id"]]])]
]);

function scope(sql: string) {
	return mysqlScope(sql.replace("|", ""), sql.indexOf("|"), catalogs, "app")!;
}

test("resolve joined, quoted, qualified and uncached tables across the cursor", () => {
	assert.deepEqual(scope("SELECT u.| FROM users AS u, `other`.`users` `left` JOIN next.items t ON t.id = u.id").sources, [
		{name: "users", alias: "u", columns: ["id", "name"]},
		{name: "users", database: "other", alias: "left", columns: ["external_id"]},
		{name: "items", database: "next", alias: "t", columns: []}
	]);
});

test("skip literals, comments and commas outside table lists", () => {
	const sql = "SELECT 'from a', \"join b\", count(*) FROM users /* join c */ # from d\n WHERE | ORDER BY id, name";
	assert.deepEqual(scope(sql).sources, [{name: "users", alias: "", columns: ["id", "name"]}]);
	for (const text of ["SELECT 'ab|'", "SELECT /* |", "SELECT 1 -- |\n FROM users", "SELECT # |"]) {
		assert.equal(scope(text), null);
	}
});

test("allow DML targets without matching assignments or ON DUPLICATE KEY UPDATE", () => {
	assert.deepEqual(scope("update users u join items i on i.sku=u.id set u.name=1, |").sources.map(t => t.alias), ["u", "i"]);
	assert.deepEqual(scope("insert into users (|) values(1) on duplicate key update id=1").sources.map(t => t.name), ["users"]);
});

test("derive output aliases and qualified stars across CTEs and derived tables", () => {
	const sql = "WITH a(uid) AS (SELECT id FROM users), b AS (SELECT a.*, count(*) AS total FROM a) SELECT | FROM (SELECT b.*, i.sku code FROM b JOIN items i) x";
	const result = scope(sql);
	assert.deepEqual(result.ctes.get("b"), ["uid", "total"]);
	assert.deepEqual(result.sources, [{name: "x", alias: "x", columns: ["uid", "total", "code"]}]);
});

test("isolate CTE bodies, derived tables and UNION arms", () => {
	const result = scope("WITH a AS (SELECT id FROM users), b AS (SELECT | FROM a) SELECT * FROM items");
	assert.deepEqual([...result.ctes.keys()], ["a"]);
	assert.deepEqual(result.sources.map(t => t.name), ["a"]);
	assert.deepEqual(scope("SELECT * FROM (SELECT * FROM users UNION ALL SELECT | FROM items) v JOIN users u").sources.map(t => t.name), ["items"]);
	assert.deepEqual(scope("SELECT | FROM (SELECT * FROM users UNION SELECT * FROM items) v").sources[0].columns, ["id", "name"]);
});

test("inner aliases shadow outer aliases and correlated queries retain visible tables", () => {
	const result = scope("SELECT * FROM users u WHERE (EXISTS (SELECT i.| FROM items i))");
	assert.equal(result.before, "SELECT i.");
	assert.equal(result.after, " FROM items i");
	assert.deepEqual(result.sources.map(t => t.alias), ["i", "u"]);
	assert.deepEqual(scope("SELECT * FROM users u WHERE EXISTS (SELECT * FROM items u WHERE |").sources.map(t => t.name), ["items"]);
});

test("keep INSERT targets separate from the SELECT supplying rows", () => {
	assert.deepEqual(scope("INSERT INTO users (|) SELECT sku FROM items").sources.map(t => t.name), ["users"]);
	assert.deepEqual(scope("INSERT INTO users (id) SELECT | FROM items").sources.map(t => t.name), ["items"]);
});
