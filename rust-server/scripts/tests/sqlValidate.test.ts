import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {validateSql} from "../core/utils/sqlValidate.ts";
import type {SqlSchema} from "../core/utils/sqlTypes.ts";

function baseSchema(): SqlSchema {
	return {
		tables: [
			{
				name: "users",
				comment: "",
				columns: [
					{name: "id", type: "INT", nullable: false, comment: "", defaultValue: null},
					{name: "name", type: "VARCHAR(100)", nullable: true, comment: "", defaultValue: null}
				],
				primaryKey: ["id"],
				indexes: [],
				foreignKeys: []
			},
			{
				name: "orders",
				comment: "",
				columns: [
					{name: "id", type: "INT", nullable: false, comment: "", defaultValue: null},
					{name: "user_id", type: "INT", nullable: false, comment: "", defaultValue: null}
				],
				primaryKey: ["id"],
				indexes: [],
				foreignKeys: []
			}
		]
	};
}

describe("validateSql", () => {
	it("accepts SELECT with known tables", () => {
		const r = validateSql("SELECT id, name FROM users", "mysql", baseSchema());
		assert.equal(r.ok, true);
		assert.deepEqual(r.diagnostics, []);
	});

	it("accepts SELECT with joined tables and qualified columns", () => {
		const r = validateSql(
			"SELECT u.id, o.user_id FROM users u JOIN orders o ON u.id = o.user_id",
			"mysql",
			baseSchema()
		);
		assert.equal(r.ok, true);
	});

	it("reports missing table and column", () => {
		assert.equal(validateSql("SELECT nope FROM users", "mysql", baseSchema()).ok, false);
		assert.equal(validateSql("SELECT id FROM missing", "mysql", baseSchema()).ok, false);
	});

	it("reports missing qualified column with table.column message", () => {
		const r = validateSql("SELECT u.nope FROM users u", "mysql", baseSchema());
		assert.equal(r.ok, false);
		assert.match(r.diagnostics[0].message, /列不存在：u\.nope/);
	});

	it("reports table-not-exist message with the table name", () => {
		const r = validateSql("SELECT id FROM missing", "mysql", baseSchema());
		assert.equal(r.ok, false);
		assert.match(r.diagnostics[0].message, /表不存在：missing/);
	});

	it("rejects EXPLAIN ANALYZE", () => {
		assert.match(
			validateSql("EXPLAIN ANALYZE SELECT 1", "mysql", baseSchema()).diagnostics[0].message,
			/EXPLAIN ANALYZE/
		);
	});

	it("validates multiple statements independently", () => {
		const okBoth = validateSql("SELECT id FROM users; SELECT id FROM orders", "mysql", baseSchema());
		assert.equal(okBoth.ok, true);

		const mixed = validateSql(
			"SELECT nope FROM users;\nSELECT id FROM missing",
			"mysql",
			baseSchema()
		);
		assert.equal(mixed.ok, false);
		assert.equal(mixed.diagnostics.length, 2);
		assert.match(mixed.diagnostics[0].message, /列不存在：nope/);
		assert.equal(mixed.diagnostics[0].line, 1);
		assert.match(mixed.diagnostics[1].message, /表不存在：missing/);
		assert.equal(mixed.diagnostics[1].line, 2);
	});

	it("accepts two updates separated by comments and semicolons", () => {
		const r = validateSql(
			`-- 取消关联
update users set name = '' where id = 1;
-- 更新用户表
UPDATE users
SET name = ''
WHERE id = 1;`,
			"mysql",
			baseSchema()
		);
		assert.equal(r.ok, true);
	});

	it("allows a single trailing semicolon", () => {
		const r = validateSql("SELECT id FROM users;", "mysql", baseSchema());
		assert.equal(r.ok, true);
	});

	it("allows a trailing semicolon followed by a line comment", () => {
		const r = validateSql("SELECT id FROM users; -- comment", "mysql", baseSchema());
		assert.equal(r.ok, true);
	});

	it("ignores a semicolon inside a line comment", () => {
		const r = validateSql("SELECT id FROM users -- has a ; in here\n", "mysql", baseSchema());
		assert.equal(r.ok, true);
	});

	it("ignores a semicolon inside a block comment", () => {
		const r = validateSql("SELECT id FROM users /* has a ; in here */", "mysql", baseSchema());
		assert.equal(r.ok, true);
	});

	it("ignores a semicolon inside a block comment even with a trailing terminator", () => {
		const r = validateSql("SELECT id /* a;b */ FROM users;", "mysql", baseSchema());
		assert.equal(r.ok, true);
	});

	it("empty is ok", () => {
		assert.equal(validateSql("  \n  ", "mysql", baseSchema()).ok, true);
	});

	it("comment-only is ok", () => {
		assert.equal(validateSql("-- just a comment\n", "mysql", baseSchema()).ok, true);
		assert.equal(validateSql("/* block comment */", "mysql", baseSchema()).ok, true);
	});

	it("reports a syntax error with ok false", () => {
		const r = validateSql("SELECT ((( invalid", "mysql", baseSchema());
		assert.equal(r.ok, false);
		assert.equal(r.diagnostics.length, 1);
		assert.equal(typeof r.diagnostics[0].message, "string");
	});

	it("reports INSERT column/value count mismatch", () => {
		const r = validateSql("INSERT INTO users (id, name) VALUES (1)", "mysql", baseSchema());
		assert.equal(r.ok, false);
	});

	it("accepts a matching INSERT", () => {
		const r = validateSql("INSERT INTO users (id, name) VALUES (1, 'a')", "mysql", baseSchema());
		assert.equal(r.ok, true);
	});

	it("checks subquery columns against the inner table, not the outer update table", () => {
		const schema: SqlSchema = {
			tables: [
				{
					name: "dou_yin_member",
					comment: "",
					columns: [
						{name: "mini_open_id", type: "VARCHAR(64)", nullable: true, comment: "", defaultValue: null}
					],
					primaryKey: [],
					indexes: [],
					foreignKeys: []
				},
				{
					name: "bzg_mini_user",
					comment: "",
					columns: [
						{name: "openid", type: "VARCHAR(64)", nullable: false, comment: "", defaultValue: null},
						{name: "mobile", type: "VARCHAR(20)", nullable: true, comment: "", defaultValue: null}
					],
					primaryKey: [],
					indexes: [],
					foreignKeys: []
				}
			]
		};
		const sql = `update dou_yin_member set mini_open_id = '' where mini_open_id in (
  select openid from bzg_mini_user where mobile = '1'
)`;
		assert.equal(validateSql(sql, "mysql", schema).ok, true);
		const missing = validateSql(
			`update dou_yin_member set mini_open_id = '' where mini_open_id in (select nope from bzg_mini_user)`,
			"mysql",
			schema
		);
		assert.equal(missing.ok, false);
		assert.match(missing.diagnostics[0].message, /列不存在：nope/);
	});
});
