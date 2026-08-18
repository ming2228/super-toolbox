import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	parsePlaceholders,
	placeholdersToDummySql,
	matchJdbcTypeCompletion,
	matchPlaceholderAttrCompletion,
	substitutePlaceholders,
	uniqueParams,
	validatePlaceholders,
	validateParamValue,
	withPlaceholdersProtected
} from "../../client/src/utils/sqlPlaceholders.ts";

describe("sql placeholders", () => {
	it("parses MyBatis #{name,jdbcType=...} and skips strings/comments", () => {
		const sql = `
			SELECT * FROM users
			-- #{skip}
			WHERE id = #{id, jdbcType=BIGINT}
			AND name = #{name,jdbcType=VARCHAR}
			AND note = '#{not}'
			AND # hash comment #{also_skip}
			AND status = #{status}
		`;
		assert.deepEqual(
			uniqueParams(sql).map((p) => [p.name, p.jdbcType]),
			[
				["id", "BIGINT"],
				["name", "VARCHAR"],
				["status", null]
			]
		);
	});

	it("reuses the first jdbcType when the same name appears twice", () => {
		const sql = "SELECT #{id,jdbcType=BIGINT} + #{id}";
		assert.deepEqual(uniqueParams(sql), [{name: "id", jdbcType: "BIGINT", remark: null}]);
	});

	it("parses a trailing remark after jdbcType", () => {
		const sql = "WHERE mobile = #{mobile,jdbcType=VARCHAR,用户手机号}";
		assert.deepEqual(uniqueParams(sql), [
			{name: "mobile", jdbcType: "VARCHAR", remark: "用户手机号"}
		]);
	});

	it("completes jdbcType only after jdbcType=", () => {
		assert.deepEqual(matchJdbcTypeCompletion("WHERE id = #{id,jdbcType=VAR"), {prefix: "VAR"});
		assert.deepEqual(matchJdbcTypeCompletion("WHERE id = #{id,jdbcType="), {prefix: ""});
		assert.equal(matchJdbcTypeCompletion("WHERE id = #{id,jdbcType=VARCHAR,备"), null);
		assert.equal(matchJdbcTypeCompletion("WHERE id = #{id}"), null);
		assert.equal(matchJdbcTypeCompletion("WHERE id = :id"), null);
	});

	it("suggests jdbcType after the first comma in a placeholder", () => {
		assert.deepEqual(matchPlaceholderAttrCompletion("WHERE mobile = #{mobile,"), {prefix: ""});
		assert.deepEqual(matchPlaceholderAttrCompletion("WHERE mobile = #{mobile, j"), {prefix: "j"});
		assert.deepEqual(matchPlaceholderAttrCompletion("#{mobile,jdbcType"), {prefix: "jdbcType"});
		assert.equal(matchPlaceholderAttrCompletion("#{mobile"), null);
		assert.equal(matchPlaceholderAttrCompletion("#{mobile,jdbcType="), null);
		assert.equal(matchPlaceholderAttrCompletion("#{mobile,jdbcType=VARCHAR,"), null);
	});

	it("substitutes literals by jdbcType", () => {
		const sql =
			"UPDATE t SET name = #{name,jdbcType=VARCHAR}, age = #{age,jdbcType=INTEGER} WHERE id = #{id,jdbcType=BIGINT}";
		assert.equal(
			substitutePlaceholders(sql, {name: "O'Brien", age: "18", id: "1"}, "mysql"),
			"UPDATE t SET name = 'O''Brien', age = 18 WHERE id = 1"
		);
	});

	it("treats empty values as NULL", () => {
		assert.equal(
			substitutePlaceholders("SELECT #{a,jdbcType=VARCHAR}", {a: ""}, "mysql"),
			"SELECT NULL"
		);
	});

	it("replaces placeholders with dummy literals for validation", () => {
		assert.equal(
			placeholdersToDummySql("SELECT * FROM t WHERE id = #{id,jdbcType=BIGINT} AND name = #{name,jdbcType=VARCHAR}"),
			"SELECT * FROM t WHERE id = 0 AND name = ''"
		);
	});

	it("does not rewrite placeholders inside string literals", () => {
		const sql = "SELECT '#{id,jdbcType=BIGINT}'";
		assert.deepEqual(parsePlaceholders(sql), []);
		assert.equal(substitutePlaceholders(sql, {id: "1"}, "mysql"), sql);
	});

	it("protects placeholders around a transform", () => {
		const sql = "select #{id,jdbcType=BIGINT} from t";
		const out = withPlaceholdersProtected(sql, (body) => body.toUpperCase());
		assert.equal(out, "SELECT #{id,jdbcType=BIGINT} FROM T");
	});

	it("rejects illegal jdbcType values", () => {
		const issues = validatePlaceholders(
			"WHERE mobile = #{mibile,jdbcType=VARCHAR、,手机号}"
		);
		assert.equal(issues.length, 1);
		assert.match(issues[0].message, /jdbcType=VARCHAR、/);
		assert.equal(issues[0].line, 1);
	});

	it("rejects missing jdbcType value and unclosed placeholders", () => {
		assert.match(validatePlaceholders("#{id,jdbcType=}")[0].message, /缺少类型/);
		assert.match(validatePlaceholders("SELECT #{id")[0].message, /未闭合/);
		assert.deepEqual(validatePlaceholders("SELECT #{id,jdbcType=VARCHAR}"), []);
	});

	it("type-checks actual parameter values", () => {
		assert.equal(validateParamValue("18", "INTEGER"), null);
		assert.equal(validateParamValue("abc", "INTEGER"), "请输入数字");
		assert.equal(validateParamValue("true", "BOOLEAN"), null);
		assert.equal(validateParamValue("maybe", "BOOLEAN"), "请输入 true / false / 1 / 0");
		assert.equal(validateParamValue("13800138000", "VARCHAR"), null);
		assert.equal(validateParamValue("", "BIGINT"), null);
	});
});
