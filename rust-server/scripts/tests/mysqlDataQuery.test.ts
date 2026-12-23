import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	assertSingleSelectQuery,
	parseUserLimit,
	intersectColumns,
	filterRowToColumns,
	buildDataQueryBatchSql,
	stripOuterLimit,
	normalizeUserSql,
	evaluateQueryColumnsAgainstSource
} from "../core/utils/mysqlDataQuery.ts";

describe("normalizeUserSql", () => {
	it("trims whitespace and strips trailing semicolons", () => {
		assert.equal(
			normalizeUserSql("  SELECT * FROM order_refund_dish WHERE dish_name = '其他';  "),
			"SELECT * FROM order_refund_dish WHERE dish_name = '其他'"
		);
		assert.equal(normalizeUserSql("SELECT 1;;"), "SELECT 1");
		assert.equal(normalizeUserSql("SELECT 1"), "SELECT 1");
	});
});

describe("assertSingleSelectQuery", () => {
	it("accepts SELECT and WITH", () => {
		assert.doesNotThrow(() => assertSingleSelectQuery("SELECT id FROM t"));
		assert.doesNotThrow(() => assertSingleSelectQuery("with x as (select 1 a) select a from x"));
		assert.doesNotThrow(() =>
			assertSingleSelectQuery("SELECT * FROM t WHERE name = '其他';")
		);
	});
	it("rejects non-select and multi-statement", () => {
		assert.throws(() => assertSingleSelectQuery("DELETE FROM t"), /SELECT/);
		assert.throws(() => assertSingleSelectQuery("SELECT 1; SELECT 2"), /多语句|一条/);
		assert.throws(() => assertSingleSelectQuery("INSERT INTO t VALUES (1)"), /SELECT/);
	});
});

describe("parseUserLimit", () => {
	it("returns null when no LIMIT", () => {
		assert.equal(parseUserLimit("SELECT * FROM t WHERE id > 1"), null);
	});
	it("parses trailing LIMIT n", () => {
		assert.equal(parseUserLimit("SELECT * FROM t LIMIT 100"), 100);
	});
	it("rejects trailing LIMIT … OFFSET …", () => {
		assert.throws(
			() => parseUserLimit("SELECT * FROM t LIMIT 10 OFFSET 0"),
			/OFFSET|WHERE/
		);
		assert.throws(
			() => parseUserLimit("SELECT * FROM t LIMIT 10 OFFSET 5"),
			/不支持 LIMIT|OFFSET/
		);
	});
	it("ignores inner LIMIT in subqueries; uses outer trailing LIMIT", () => {
		assert.equal(
			parseUserLimit("SELECT * FROM (SELECT * FROM inner LIMIT 10) x LIMIT 100"),
			100
		);
		assert.equal(parseUserLimit("SELECT * FROM (SELECT * FROM inner LIMIT 10) x"), null);
	});
	it("ignores LIMIT inside string literals", () => {
		assert.equal(parseUserLimit("SELECT 'LIMIT 999' FROM t LIMIT 50"), 50);
		assert.equal(parseUserLimit("SELECT 'LIMIT 999' FROM t WHERE note = 'LIMIT 50'"), null);
	});
	it("throws when LIMIT is not a constant", () => {
		assert.throws(() => parseUserLimit("SELECT * FROM t LIMIT @n"), /LIMIT/);
	});
});

describe("intersectColumns", () => {
	it("computes mapped extra missing", () => {
		const r = intersectColumns(["a", "b", "x"], ["a", "b", "c"]);
		assert.deepEqual(r.mapped.sort(), ["a", "b"]);
		assert.deepEqual(r.extra, ["x"]);
		assert.deepEqual(r.missing, ["c"]);
	});

	it("empty intersection means no insert columns", () => {
		const mapped = intersectColumns(["a"], ["b"]).mapped;
		assert.equal(mapped.length, 0);
	});
});

describe("filterRowToColumns", () => {
	it("keeps only listed keys", () => {
		assert.deepEqual(filterRowToColumns({a: 1, b: 2, x: 3}, ["a", "b"]), {a: 1, b: 2});
	});
});

describe("buildDataQueryBatchSql", () => {
	it("wraps user sql as derived table with limit offset params", () => {
		const {sql, params} = buildDataQueryBatchSql("SELECT id, name FROM t WHERE a=1", 20, 50);
		assert.match(sql, /FROM\s*\(/i);
		assert.match(sql, /LIMIT\s*\?/i);
		assert.deepEqual(params, [50, 20]);
	});

	it("strips trailing semicolon before wrapping as derived table", () => {
		const {sql} = buildDataQueryBatchSql(
			"SELECT * FROM order_refund_dish WHERE dish_name = '其他';",
			0,
			50
		);
		assert.match(sql, /FROM\s*\(\s*SELECT \* FROM order_refund_dish WHERE dish_name = '其他'\s*\)/i);
		assert.doesNotMatch(sql, /;\s*\)/);
	});
});

describe("stripOuterLimit", () => {
	it("removes trailing LIMIT n", () => {
		assert.equal(stripOuterLimit("SELECT * FROM t LIMIT 100").trim(), "SELECT * FROM t");
	});
});

describe("evaluateQueryColumnsAgainstSource", () => {
	it("throws when no columns match the source table", () => {
		assert.throws(
			() => evaluateQueryColumnsAgainstSource(["x", "y"], ["a", "b"]),
			/查询结果没有与源表匹配的字段/
		);
	});

	it("returns mapped, extra, and missing columns", () => {
		const r = evaluateQueryColumnsAgainstSource(["a", "b", "x"], ["a", "b", "c"]);
		assert.deepEqual(r.mappedColumns, ["a", "b"]);
		assert.deepEqual(r.extraColumns, ["x"]);
		assert.deepEqual(r.missingColumns, ["c"]);
	});
});
