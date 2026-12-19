import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import Fastify from "fastify";
import {normalizeDatabaseCellValue} from "../../shared/databaseCellValues.js";
import {databaseQueryPageSize, type DatabaseColumn, type DatabaseTableSchema} from "../../shared/databaseManager.js";
import {databaseManagerRoutes} from "../src/routes/databaseManager.js";
import {buildRowMutation, buildRowsQuery, DatabaseManager} from "../src/utils/databaseManager.js";
import {assertReadOnlySql, inTransactionFlag, isReadOnlyTransaction, mcpMysqlErrorMessage, readOnlyTransactionFlag} from "../src/utils/mysqlWorkbench.js";
import {MysqlQueryBatch} from "../src/utils/mysqlQueryBatch.js";
import {validateMysqlQueryEditor} from "../src/utils/mysqlQueryDiagnostics.js";
import {mysqlColumnDefinition, mysqlHoverReference, mysqlTableReference} from "../src/utils/mysqlTableReference.js";
import {MysqlQueryResults} from "../src/utils/mysqlQueryResults.js";
import {editableColumnTypes, editStrategy, MysqlRowEdits, planCellEdit, planQueryDelete, planRowEdit, previewCellEdit, type MysqlRowSource} from "../src/utils/mysqlRowEdits.js";
import {MysqlCellTexts} from "../src/utils/mysqlCellTexts.js";
import {rejectMcpDatabaseHttp} from "../src/utils/mcpDatabaseHttp.js";
import {closeVaultDb} from "../src/utils/vaultDb.js";

const baseCol: DatabaseColumn = {
	name: "id", type: "bigint unsigned", dataType: "bigint", nullable: false, defaultValue: null,
	extra: "", comment: "", writable: true
};
const schema: DatabaseTableSchema = {
	type: "table", primaryKey: ["id", "tenant"],
	columns: [
		baseCol,
		{...baseCol, name: "tenant", dataType: "varchar", type: "varchar(20)"},
		{...baseCol, name: "remark", dataType: "text", type: "text", nullable: true},
		{...baseCol, name: "payload", dataType: "blob", type: "blob", writable: false}
	]
};
const target = {connectionId: "fixture", database: "sample-db", table: "odd`table"};

test("finds a table at the editor position without confusing column references, aliases or comments", () => {
	const sql = "SELECT '🍵';\n SELECT a.id FROM `sample-db`./* comment */`odd``table` AS a JOIN other b ON a.id = b.id; SELECT";
	assert.deepEqual(mysqlTableReference(sql, sql.indexOf("odd")), {database: "sample-db", table: "odd`table"});
	assert.deepEqual(mysqlTableReference(sql, sql.indexOf("sample-db")), {database: "sample-db", table: "odd`table"});
	assert.deepEqual(mysqlTableReference(sql, sql.indexOf("other") + "other".length - 1), {table: "other"});
	for (const text of ["a.id", "comment", "AS a", "b.id"]) {
		const position = sql.indexOf(text) + (text === "AS a" ? 3 : 0);
		assert.equal(mysqlTableReference(sql, position), undefined);
	}
});

test("skips CTE references while resolving physical tables within their queries", () => {
	const sql = "WITH a AS (SELECT * FROM a), b AS (SELECT * FROM a) SELECT * FROM b JOIN `sample-db`.b ON 1";
	assert.deepEqual(mysqlTableReference(sql, sql.indexOf("FROM a") + 5), {table: "a"});
	assert.equal(mysqlTableReference(sql, sql.lastIndexOf("FROM a") + 5), undefined);
	assert.equal(mysqlTableReference(sql, sql.indexOf("FROM b") + 5), undefined);
	assert.deepEqual(mysqlTableReference(sql, sql.indexOf(".b") + 1), {database: "sample-db", table: "b"});
});

test("resolves hovered tables, fields and aliases within the statement and restores editor offsets", () => {
	const sql = "SELECT '🚀'; SELECT o.id AS user_id, COUNT(*) AS total, label FROM `sample-db`.orders o JOIN other p ON o.id=p.id ORDER BY total";
	const column = sql.indexOf("o.id") + 2;
	assert.deepEqual(mysqlHoverReference(sql, column), {
		from: column, to: column + 2, kind: "column", name: "id", tables: [{database: "sample-db", table: "orders"}]
	});
	const alias = mysqlHoverReference(sql, sql.indexOf("o.id"));
	assert.deepEqual(alias && alias.kind === "alias" && [alias.aliasKind, alias.name, alias.sql], ["table", "o", "`sample-db`.orders"]);
	const table = mysqlHoverReference(sql, sql.indexOf("orders"));
	assert.deepEqual(table && table.kind === "table" && table.table, {database: "sample-db", table: "orders"});
	const unqualified = mysqlHoverReference(sql, sql.indexOf("label"));
	assert.deepEqual(unqualified && unqualified.kind === "column" && unqualified.tables, [{database: "sample-db", table: "orders"}, {table: "other"}]);
	for (const offset of [sql.indexOf("total"), sql.lastIndexOf("total")]) {
		const fieldAlias = mysqlHoverReference(sql, offset);
		assert.deepEqual(fieldAlias && fieldAlias.kind === "alias" && [fieldAlias.aliasKind, fieldAlias.name, fieldAlias.sql], ["column", "total", "COUNT(*)"]);
	}
	assert.equal(mysqlHoverReference(sql, sql.indexOf("🚀")), undefined);
});

test("honors nested alias scopes, quoted names and local CTEs", () => {
	const sql = "WITH c AS (SELECT inner_o.id FROM other inner_o) SELECT O.id, c.id, (SELECT o.id FROM nested o) AS `sub alias` FROM orders O JOIN c ON O.id=c.id";
	const outer = mysqlHoverReference(sql, sql.indexOf("O.id") + 2);
	assert.deepEqual(outer && outer.kind === "column" && outer.tables, [{table: "orders"}]);
	const inner = mysqlHoverReference(sql, sql.indexOf("SELECT o.id") + 9);
	assert.deepEqual(inner && inner.kind === "column" && inner.tables, [{table: "nested"}]);
	const derived = mysqlHoverReference(sql, sql.indexOf("c.id") + 2);
	assert.ok(derived?.kind === "alias" && derived.aliasKind === "derivedColumn" && derived.sql === "SELECT inner_o.id FROM other inner_o");
	const quoted = mysqlHoverReference(sql, sql.indexOf("sub alias"));
	assert.ok(quoted?.kind === "alias" && quoted.name === "sub alias");
	const folded = "SELECT a.id FROM db.tbl A";
	assert.equal(mysqlHoverReference(folded, 9), undefined);
	assert.equal(mysqlHoverReference(folded, 9, "", 1)?.kind, "column");
});

test("extracts exact column definitions without interpreting commas or generated expressions as separators", () => {
	const ddl = "CREATE TEMPORARY TABLE `orders` (`named` enum('🚀','a,b') DEFAULT 'a,b' COMMENT 'value, with punctuation', " +
		"`derived` bigint GENERATED ALWAYS AS ((42)) STORED, PRIMARY KEY (`derived`)) ENGINE=InnoDB";
	assert.equal(mysqlColumnDefinition(ddl, "named"), "`named` enum('🚀','a,b') DEFAULT 'a,b' COMMENT 'value, with punctuation'");
	assert.equal(mysqlColumnDefinition(ddl, "DERIVED"), "`derived` bigint GENERATED ALWAYS AS ((42)) STORED");
	assert.equal(mysqlColumnDefinition(ddl, "missing"), undefined);
});

test("ignores modifier clicks outside table references before looking up a database session", async (t) => {
	const manager = new DatabaseManager();
	t.after(() => manager.close());
	const sql = "SELECT id /* from missing */ FROM orders AS alias";
	for (const text of ["id", "missing", "alias", " AS "]) {
		assert.deepEqual(await manager.ddlReference("missing", {
			sql, position: sql.indexOf(text), session: "expired"
		}), {definition: null});
	}
});

test("identifies executed temporary table declarations and drops without changing their SQL", () => {
	const batch = new MysqlQueryBatch('CREATE /* marker */ TEMPORARY TABLE IF NOT EXISTS "schema".`odd``table` (id int); ' +
		"DROP TEMPORARY TABLE IF EXISTS `odd``table`, other.second; CREATE TABLE permanent (id int)");
	assert.deepEqual(batch.next(false, true)?.tableChange, {
		kind: "create", tables: [{database: "schema", table: "odd`table"}]
	});
	assert.deepEqual(batch.next()?.tableChange, {
		kind: "drop", tables: [{table: "odd`table"}, {database: "other", table: "second"}]
	});
	assert.equal(batch.next()?.tableChange, undefined);
});

test("validates and normalizes pasted values without converting large integers to numbers", () => {
	const normalize = (dataType: string, type: string, input: string | null, nullable = true) =>
		normalizeDatabaseCellValue({dataType, type, nullable}, input);
	assert.equal(normalize("int", "int", "-12.9"), "-12");
	assert.equal(normalize("int", "int", "+7"), "7");
	assert.equal(normalize("int", "int unsigned", "-0.9"), undefined);
	assert.equal(normalize("bigint", "bigint", "-9223372036854775808.9"), "-9223372036854775808");
	assert.equal(normalize("bigint", "bigint", "9223372036854775808"), undefined);
	assert.equal(normalize("bigint", "bigint unsigned", "+18446744073709551615.9"), "18446744073709551615");
	assert.equal(normalize("bigint", "bigint unsigned", "18446744073709551616"), undefined);
	assert.equal(normalize("int", "int", "12.5kg"), undefined);
	assert.equal(normalize("decimal", "decimal(5,2)", "+010.20"), "010.20");
	assert.equal(normalize("decimal", "decimal(5,2)", "10.123"), undefined);
	assert.equal(normalize("datetime", "datetime(3)", "2024-02-29T12:03:45.123"), "2024-02-29 12:03:45.123");
	assert.equal(normalize("datetime", "datetime", "2026-02-29 12:03:45"), undefined);
	assert.equal(normalize("datetime", "datetime(3)", "2024-02-29 12:03:45.1234"), undefined);
	assert.equal(normalize("time", "time", "-838:59:59"), "-838:59:59");
	assert.equal(normalize("time", "time", "839:00:00"), undefined);
	assert.equal(normalize("json", "json", '{"valid":true}'), '{"valid":true}');
	assert.equal(normalize("json", "json", "[]"), "[]");
	for (const value of ["null", "1", '"null"', "false", "{}{}"]) assert.equal(normalize("json", "json", value), undefined);
	assert.equal(normalize("varchar", "varchar(20)", "null"), "null");
	assert.equal(normalize("json", "json", null), null);
	assert.equal(normalize("json", "json", null, false), undefined);
});

test("combines staged fields in one update with original-value checks and explicit SQL NULL", () => {
	const columns = schema.columns.map(({name}) => name);
	const source: MysqlRowSource = {
		target, columns, session: "pool", allowAll: true, schema: {...schema, uniqueKeys: [], engine: "InnoDB"},
	};
	const original = ["42", "east", "old", null];
	const changes = [{column: 2, value: null}, {column: 1, value: "west"}];
	const plan = planRowEdit(source, original, changes, source.schema);
	assert.match(plan.sql, /SET `remark` = \?, `tenant` = \? WHERE .*`id`.*AND.*`remark`.*AND.*`tenant`.*LIMIT 1$/);
	assert.deepEqual(plan.params, [null, "west", "42", "east", "old", "east"]);
	assert.match(previewCellEdit(plan, true), /SET `remark` = NULL, `tenant` = 'west'/);
	assert.throws(() => planRowEdit(source, original, [{column: 1, value: null}], source.schema), /值不合法/);
});

test("inline edits prioritize complete keys and compare nullable original values when no key is usable", () => {
	const columns = schema.columns.map(({name}) => name);
	const original = ["18446744073709551615", "east", null, Buffer.from([0, 255])];
	const source: MysqlRowSource = {
		target, columns, session: "pool", allowAll: true,
		schema: {...schema, uniqueKeys: [["id", "tenant"]], engine: "InnoDB"},
	};
	const primary = planCellEdit(source, original, 2, "line one\nline two", source.schema);
	assert.equal(editStrategy(source, original)?.kind, "primary");
	assert.match(primary.sql, /`id` = CAST\(\? AS DECIMAL\(20,0\)\).*`tenant` = \?.*`remark` IS NULL LIMIT 1/);
	assert.match(previewCellEdit(primary), /line one\\nline two/);
	assert.equal(primary.lockSql, undefined);
	assert.equal(editStrategy({...source, columns: ["tenant", "remark"]}, ["east", null]), undefined);

	const noPrimary = {...source, schema: {...source.schema, primaryKey: []}};
	assert.equal(editStrategy(noPrimary, original)?.kind, "unique");
	const unkeyed = [original[0]!, null, "", original[3]!];
	const fallback = planCellEdit(noPrimary, unkeyed, 2, "new", noPrimary.schema);
	assert.match(fallback.lockSql!, /`tenant` IS NULL.*`remark`.*`payload`.*LIMIT 2 FOR UPDATE/);
	assert.deepEqual(fallback.params, ["new", unkeyed[0], "", unkeyed[3]]);
	assert.match(previewCellEdit(fallback), /X'00ff'/i);
	assert.equal(editStrategy({...noPrimary, schema: {...noPrimary.schema, engine: "MyISAM"}}, unkeyed), undefined);
	assert.throws(() => planCellEdit(noPrimary, unkeyed, 2, "new", {...noPrimary.schema, uniqueKeys: [["id"]]}), /无法可靠定位/);
});

test("uses UPDATE privileges for edits without treating them as INSERT privileges", () => {
	const restricted = {...schema, uniqueKeys: [], engine: "InnoDB", updateDeniedColumns: ["remark"]};
	const source: MysqlRowSource = {target, columns: ["id", "tenant", "remark"], session: "query", allowAll: false, schema: restricted};
	const original = ["42", "east", "old"];
	assert.deepEqual(Object.keys(editableColumnTypes(source)), ["0", "1"]);
	assert.throws(() => planCellEdit(source, original, 2, "new", restricted), {statusCode: 403, message: "只读，不可更新"});
	assert.throws(() => planCellEdit({...source, schema: {...restricted, updateDeniedColumns: []}}, original, 2, "new", restricted),
		{statusCode: 403, message: "只读，不可更新"});
	assert.match(planCellEdit(source, original, 1, "west", restricted).sql, /SET `tenant` = \?/);
	assert.throws(() => buildRowMutation(target, restricted, "update", [{column: "remark", value: "new"}], ["42", "east"]),
		{statusCode: 403, message: "只读，不可更新"});
	assert.match(buildRowMutation(target, restricted, "insert", [{column: "remark", value: "new"}]).sql, /^INSERT /);
});

test("query deletes use the complete original key in index order and verify projected values", () => {
	const source: MysqlRowSource = {target, columns: ["remark", "tenant", "id"], session: "query", allowAll: true,
		schema: {...schema, uniqueKeys: [["tenant"]], engine: "InnoDB"}};
	const values = [null, "east", "9007199254740993"];
	const plan = planQueryDelete(source, values, source.schema);
	assert.ok(plan.sql.startsWith("DELETE FROM `sample-db`.`odd``table` WHERE `id` = CAST(? AS DECIMAL(20,0)) AND `tenant` = ?"));
	assert.ok(plan.sql.includes("`remark` IS NULL"));
	assert.ok(plan.sql.endsWith("LIMIT 1"));
	assert.deepEqual(plan.params, ["9007199254740993", "east", "east", "9007199254740993"]);
	for (const invalid of [
		{...source, session: "pool" as const}, {...source, session: "table" as const},
		{...source, columns: ["remark", "tenant"]}, {...source, schema: {...source.schema, primaryKey: []}},
	]) assert.throws(() => planQueryDelete(invalid, values, invalid.schema), {statusCode: 409});
	assert.throws(() => planQueryDelete(source, values, {...source.schema, primaryKey: ["id"]}), {statusCode: 409});
	assert.throws(() => planQueryDelete(source, values, {...source.schema, type: "view"}), {statusCode: 409});
	assert.throws(() => planQueryDelete(source, values, {...source.schema, columns: schema.columns.slice(0, 2)}), {statusCode: 409});
});

test("inline edit references are scoped to one connection and session and can be consumed once", () => {
	const source: MysqlRowSource = {target, columns: ["id", "tenant", "remark"], session: "query", allowAll: true,
		schema: {...schema, uniqueKeys: [], engine: "InnoDB"}};
	const snapshots = new MysqlRowEdits();
	const id = snapshots.save(source, "console", ["9007199254740993", "east", "old"]);
	assert.ok(id);
	assert.deepEqual(snapshots.read(target.connectionId, "console", id).values, ["9007199254740993", "east", "old"]);
	assert.throws(() => snapshots.read(target.connectionId, "different", id), /已过期/);
	assert.throws(() => snapshots.read("different", "console", id), /已过期/);
	snapshots.consume(id);
	assert.throws(() => snapshots.read(target.connectionId, "console", id), /已过期/);
});

test("unkeyed edits omit generated columns from both update and locking predicates", () => {
	const virtual = {...baseCol, name: "derived_virtual", extra: "VIRTUAL GENERATED", writable: false};
	const stored = {...virtual, name: "derived_stored", extra: "STORED GENERATED"};
	const remark = {...schema.columns[2]!, extra: "DEFAULT_GENERATED"};
	const columns = [schema.columns[1]!, remark, schema.columns[3]!, virtual, stored];
	const source: MysqlRowSource = {
		target, columns: ["tenant", "remark", "payload"], session: "query", allowAll: true,
		schema: {type: "table", columns, primaryKey: [], uniqueKeys: [["tenant", "derived_stored"]], engine: "InnoDB"},
	};
	const payload = Buffer.from([0, 255]);
	const plan = planCellEdit(source, [null, "old", payload], 1, "new", source.schema);
	assert.ok(plan.lockSql);
	for (const sql of [plan.sql, plan.lockSql]) {
		assert.doesNotMatch(sql, /derived_(virtual|stored)/);
		assert.match(sql, /`tenant` IS NULL.*`remark`.*CAST\(`payload` AS BINARY\)/);
	}
	assert.match(plan.lockSql, /LIMIT 2 FOR UPDATE$/);
	assert.match(plan.sql, /LIMIT 1$/);
	assert.deepEqual(plan.identityParams, ["old", payload]);
	assert.deepEqual(plan.params, ["new", "old", payload]);
	assert.equal(editStrategy({...source, columns: ["tenant", "remark"]}, [null, "old"]), undefined);

	const keyed = {...source, columns: [...source.columns, stored.name]};
	const original = ["east", "old", payload, "123"];
	const unique = planCellEdit(keyed, original, 1, "new", keyed.schema);
	assert.match(unique.sql, /`tenant` = \?.*`derived_stored` = CAST\(\? AS DECIMAL\(20,0\)\)/);
	assert.equal(unique.lockSql, undefined);
	assert.throws(() => planCellEdit(keyed, original, 3, "456", keyed.schema), /没有可提交的字段修改/);
});

test("keeps long cell text apart from its preview and scopes it to the connection and session", () => {
	const texts = new MysqlCellTexts();
	const full = "第一行\n" + "数据".repeat(2600) + "\n完整结尾";
	const cell = texts.preview(full, "fixture", "session");
	assert.ok(typeof cell === "object" && cell?.kind === "truncated" && cell.textId);
	assert.equal(cell.text, full.slice(0, 4096));
	assert.equal(texts.read("fixture", cell.textId, "other"), undefined);
	assert.equal(texts.read("other", cell.textId, "session"), undefined);
	assert.equal(texts.read("fixture", cell.textId, "session"), full);
	assert.deepEqual(texts.preview(full), {kind: "truncated", text: cell.text});
	assert.equal(texts.preview("短文本"), "短文本");
	texts.forget("fixture", "session");
	assert.equal(texts.read("fixture", cell.textId, "session"), undefined);
});

test("builds bounded MySQL pages with a literal filter and a composite-key sort", () => {
	const plan = buildRowsQuery(target, schema, {page: 3, size: 25, filterColumn: "remark", filter: "%_='"});
	assert.match(plan.sql, /FROM `sample-db`\.`odd``table` WHERE CAST\(`remark` AS CHAR\) LIKE \? ESCAPE '='/);
	assert.match(plan.sql, /ORDER BY `id`, `tenant` LIMIT 26 OFFSET 50$/);
	assert.match(plan.sql, /OCTET_LENGTH\(`payload`\)/);
	assert.deepEqual(plan.params, ["%=%=_=='%"]);
	assert.throws(() => buildRowsQuery(target, schema, {page: 1, size: 25, filterColumn: "missing", filter: "x"}), /筛选字段/);
});

test("keeps values separate from identifiers and requires the complete primary key for mutation", () => {
	const key = ["18446744073709551614", "literal'"];
	const plan = buildRowMutation(target, schema, "update", [{column: "remark", value: "O'Brien"}], key);
	assert.match(plan.sql, /UPDATE `sample-db`\.`odd``table` SET `remark` = \? WHERE .+ AND `tenant` = \? LIMIT 1$/);
	assert.match(plan.sql, /`id` = CAST\(\? AS DECIMAL\(20,0\)\)/);
	assert.match(buildRowMutation(target, schema, "delete", [], key, true).sql, /`id` = CAST\(\? AS UNSIGNED\)/);
	assert.deepEqual(plan.params, ["O'Brien", ...key]);
	assert.throws(() => buildRowMutation(target, schema, "delete", [], [key[0]!]), /完整的主键/);
	assert.throws(() => buildRowMutation(target, schema, "delete", [], ["abc", key[1]!]), /主键值无效/);
	assert.throws(() => buildRowMutation(target, schema, "delete", [], ["18446744073709551616", key[1]!]), /超出类型范围/);
	assert.throws(() => buildRowMutation(target, schema, "update", [{column: "id", value: "1"}], key), /不可写字段/);
	assert.throws(() => buildRowMutation(target, schema, "insert", [{column: "payload", value: "bad"}]), /不可写字段/);
	assert.throws(() => buildRowMutation(target, {...schema, type: "view"}, "insert", []), /视图仅支持查看/);
});

test("read-only SQL supports cross-schema joins, CTEs and subqueries", () => {
	assert.doesNotThrow(() => assertReadOnlySql(`WITH paid AS (SELECT id FROM billing.payments)
		SELECT a.id FROM orders AS a JOIN crm.customers AS c ON c.id = a.id
		WHERE EXISTS(SELECT 1 FROM paid WHERE paid.id = a.id);`));
	assert.doesNotThrow(() => assertReadOnlySql("SHOW TABLES"));
	assert.doesNotThrow(() => assertReadOnlySql("EXPLAIN SELECT COUNT(*) FROM orders"));
});

test("read-only SQL rejects direct writes, side effects and executable comments", () => {
	for (const sql of [
		"UPDATE orders SET id = 2", "WITH ids AS (SELECT 1) DELETE FROM orders", "SELECT 1; SELECT 2;",
		"SELECT 1 /*! INTO OUTFILE 'x' */", "SELECT 1 INTO DUMPFILE 'x'", "SELECT @id := 1",
		"SELECT * FROM orders FOR UPDATE", "SELECT * FROM orders LOCK IN SHARE MODE",
		"SELECT reporting.write_data()", "SELECT GET_LOCK('test', 1)", "SELECT LOAD_FILE('x')",
		"CALL mutate()", "SET SESSION TRANSACTION READ WRITE", "EXPLAIN ANALYZE DELETE FROM orders"
	]) assert.throws(() => assertReadOnlySql(sql), {statusCode: 403}, sql);
});

test("keeps diagnostics while redacting saved MySQL and SSH credentials", () => {
	const credentials = {
		host: "mysql.example.test", port: 3306, user: "report+reader", password: "fixture-db'password",
		sshSecret: "fixture-private-key\nsecond-line",
		transport: {ca: "fixture-cert", ssh: {
			host: "ssh.example.test", port: 22, user: "fixture-ssh-user", fingerprint: "fixture-key-pin", auth: "key" as const
		}}
	};
	const login = Object.assign(new Error("Access denied for user 'report+reader'@'127.0.0.1' (using password: YES)"),
		{code: "ER_ACCESS_DENIED_ERROR", sql: "internal request details"});
	assert.equal(mcpMysqlErrorMessage(login, credentials),
		"ER_ACCESS_DENIED_ERROR: Access denied for user '[REDACTED]'@'127.0.0.1' (using password: YES)");

	const query = Object.assign(new Error("unused diagnostic"), {code: "ER_DUP_ENTRY",
		sqlMessage: String.raw`Duplicate entry 'fixture-db\'password' for key 'report+reader_stats.PRIMARY'`});
	assert.equal(mcpMysqlErrorMessage(query, credentials),
		"ER_DUP_ENTRY: Duplicate entry '[REDACTED]' for key 'report+reader_stats.PRIMARY'");
	const ssh = new Error(String.raw`SSH handshake failed for fixture-ssh-user: fixture-private-key\nsecond-line (fixture-cert, fixture-key-pin)`);
	assert.equal(mcpMysqlErrorMessage(ssh, credentials),
		"SSH handshake failed for [REDACTED]: [REDACTED] ([REDACTED], [REDACTED])");
	const network = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3306"), {code: "ECONNREFUSED"});
	assert.match(mcpMysqlErrorMessage(network, credentials), /ECONNREFUSED 127\.0\.0\.1:3306/);
});

test("splits MySQL statements around quoted delimiters, comments and DELIMITER directives", () => {
	const reader = new MysqlQueryBatch(`-- a comment ; alone
		SELECT ';' AS \`value;\`, 'it''s fine'; SELECT 2--1;
		DELIMITER $$
		CREATE PROCEDURE my_proc() BEGIN SELECT ';'; SELECT 2; END$$
		DELIMITER ;
		# trailing comment ;`);
	assert.match(reader.next()!.sql, /SELECT ';' AS `value;`, 'it''s fine' LIMIT 500$/);
	assert.equal(reader.next()!.sql, "SELECT 2--1 LIMIT 500");
	assert.equal(reader.next()!.sql, "CREATE PROCEDURE my_proc() BEGIN SELECT ';'; SELECT 2; END");
	assert.equal(reader.next(), undefined);
	const mode = new MysqlQueryBatch("SET sql_mode='NO_BACKSLASH_ESCAPES'; SELECT 'a\\'; SELECT 3;");
	assert.match(mode.next()!.sql, /^SET /);
	assert.equal(mode.next(true)!.sql, "SELECT 'a\\' LIMIT 500");
	assert.equal(mode.next(true)!.sql, "SELECT 3 LIMIT 500");
	const doubleQuoted = new MysqlQueryBatch(String.raw`SELECT "a\";b"; SELECT 4;`);
	assert.match(doubleQuoted.next()!.sql, /;b" LIMIT 500$/);
	assert.equal(doubleQuoted.next()!.sql, "SELECT 4 LIMIT 500");
});

test("reports the original SQL token ranges for progress and keeps editor diagnostics in UTF-16 coordinates", () => {
	const sql = "-- first\nSELECT '🔥;' AS value;\n\n-- next\nSELECT '😀', FROM orders;";
	const reader = new MysqlQueryBatch(sql);
	const first = reader.next()!;
	const second = reader.next()!;
	assert.equal(first.from, sql.indexOf("SELECT"));
	assert.equal(sql.slice(first.from, first.to), "SELECT '🔥;' AS value");
	assert.equal(second.from, sql.lastIndexOf("SELECT"));
	assert.equal(sql.slice(second.from, second.to), "SELECT '😀', FROM orders");
	const diagnostics = validateMysqlQueryEditor(sql);
	assert.equal(diagnostics.length, 1);
	assert.equal(sql.slice(diagnostics[0]!.from, diagnostics[0]!.to), "FROM");
});

test("validates routine bodies with custom delimiters and locates unclosed SQL quotes", () => {
	const routine = "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT ';'; END$$\nDELIMITER ;\nSELECT 1;";
	assert.deepEqual(validateMysqlQueryEditor(routine), []);
	const incomplete = "SELECT 1;\nSELECT 'unclosed";
	assert.deepEqual(validateMysqlQueryEditor(incomplete), [{from: incomplete.indexOf("'"), to: incomplete.indexOf("'") + 1,
		message: "SQL 字符串或标识符未闭合"}]);
});

test("inserts an outer LIMIT without changing nested limits, user offsets, writes or locking clauses", () => {
	const reader = new MysqlQueryBatch([
		"SELECT * FROM (SELECT * FROM orders LIMIT 3) t",
		"SELECT * FROM orders LIMIT 8 OFFSET 6",
		"SELECT * FROM orders LIMIT 8,6",
		"WITH c AS (SELECT 1 LIMIT 1) SELECT * FROM c",
		"WITH c AS (SELECT 1) UPDATE orders SET id=4",
		"INSERT INTO archive SELECT * FROM orders",
		"(SELECT id FROM old_orders LIMIT 1) UNION (SELECT id FROM new_orders) ORDER BY id",
		"SELECT * FROM orders FOR UPDATE",
		"SELECT * FROM orders INTO OUTFILE '/tmp/fixture'",
		"SELECT * FROM orders # trailing comment LIMIT 16"
	].join(";\n"));
	const nested = reader.next()!;
	assert.match(nested.sql, /LIMIT 3\) t LIMIT 500$/);
	assert.match(nested.sqlAtOffset!(1000), /LIMIT 3\) t LIMIT 500 OFFSET 1000$/);
	const manual = reader.next()!;
	assert.equal(manual.sql, "SELECT * FROM orders LIMIT 8 OFFSET 6");
	assert.equal(manual.sqlAtOffset, undefined);
	assert.equal(reader.next()!.sql, "SELECT * FROM orders LIMIT 8,6");
	assert.match(reader.next()!.sql, /SELECT \* FROM c LIMIT 500$/);
	assert.equal(reader.next()!.sql, "WITH c AS (SELECT 1) UPDATE orders SET id=4");
	assert.equal(reader.next()!.sql, "INSERT INTO archive SELECT * FROM orders");
	assert.match(reader.next()!.sql, /ORDER BY id LIMIT 500$/);
	const locking = reader.next()!;
	assert.match(locking.sql, /LIMIT 500 FOR UPDATE$/);
	assert.equal(locking.sqlAtOffset, undefined);
	assert.equal(reader.next()!.sql, "SELECT * FROM orders INTO OUTFILE '/tmp/fixture'");
	assert.match(reader.next()!.sqlAtOffset!(500), /LIMIT 500 OFFSET 500\s+# trailing comment LIMIT 16$/);
});

test("uses the active transaction mode ahead of the session default", () => {
	assert.equal(isReadOnlyTransaction(0, true), true);
	assert.equal(isReadOnlyTransaction(inTransactionFlag, true), false);
	assert.equal(isReadOnlyTransaction(inTransactionFlag | readOnlyTransactionFlag, false), true);
	assert.equal(isReadOnlyTransaction(0, false), false);
});

test("caches and pages the results separately, and rejects stale or foreign batch lookups", () => {
	const store = new MysqlQueryResults();
	const batch = store.start("connection", "console");
	const first = store.addResult(batch, {statement: 1, part: 1, columns: ["id"], summary: "orders", readOnly: true});
	const second = store.addResult(batch, {statement: 2, part: 1, columns: ["id"], summary: "payments", readOnly: false});
	for (let index = 0; index < 1060; index++) store.addRow(batch, first, [String(index)]);
	store.addRow(batch, second, ["different result"]);
	assert.equal(store.page("connection", "console", batch.id, 0, 1, 25), undefined);
	const metadata = store.complete(batch);
	assert.equal(metadata[0]?.rows?.length, 500);
	assert.equal(metadata[0]?.rowCount, 1060);
	assert.equal(store.page("connection", "console", batch.id, 0, 2, databaseQueryPageSize)?.readOnly, true);
	assert.equal(store.page("connection", "console", batch.id, 1, 1, databaseQueryPageSize)?.readOnly, false);
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 2, databaseQueryPageSize)?.rows.at(-1), ["999"]);
	assert.equal(store.page("connection", "console", batch.id, 0, 3, databaseQueryPageSize)?.rows.length, 60);
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 3, 25)?.rows[0], ["50"]);
	assert.deepEqual(store.page("connection", "console", batch.id, 1, 1, 25)?.rows, [["different result"]]);
	assert.equal(store.page("another", "console", batch.id, 0, 1, 25), undefined);
	store.start("connection", "console");
	assert.equal(store.page("connection", "console", batch.id, 0, 1, 25), undefined);
});

const replayContext = {session: Symbol(), fingerprint: "connection", sqlMode: "", canReconnect: true};

test("replays only the matching result after row expiry and revokes it on lock", async () => {
	const store = new MysqlQueryResults();
	const batch = store.start("connection", "console");
	const sql = "SELECT 42 LIMIT 600 OFFSET 3";
	const info = {statement: 1, part: 1, columns: ["id"], summary: sql, sql};
	store.addRow(batch, store.addResult(batch, info), ["old"]);
	store.setResultQuery(batch, 0, sql, false, replayContext);
	const [response] = store.complete(batch);
	assert.equal(response?.sql, sql);
	assert.ok(response?.replayToken);
	assert.ok(!JSON.stringify(batch).includes(sql));
	const replay = {sql, replayToken: response.replayToken};
	batch.accessed -= 301_000;
	store.sweep(false);
	assert.equal(store.page("connection", "console", batch.id, 0, 1, 500), undefined);
	for (const invalid of [{...replay, sql: "SELECT 43"}, {...replay, replayToken: "x".repeat(48)}]) {
		assert.equal(await store.refresh("connection", "console", batch.id, 0, 1, invalid, async () => assert.fail()), undefined);
	}
	assert.equal(store.queryContext("other", "console", batch.id, 0, replay), undefined);
	const fresh = await store.refresh("connection", "console", batch.id, 0, 1, replay, async (current, statement) => {
		assert.equal(statement, sql);
		store.addRow(current, store.addResult(current, {...info, sql: undefined, summary: ""}), ["fresh"]);
	});
	assert.equal(fresh?.result.sql, sql);
	assert.equal(fresh?.result.replayToken, replay.replayToken);
	assert.deepEqual(fresh?.result.rows, [["fresh"]]);
	assert.ok(!JSON.stringify(batch).includes(sql));
	store.sweep(true);
	assert.equal(store.queryContext("connection", "console", batch.id, 0, replay), undefined);
});

test("fetches a full automatic next page and stops on a short or empty page without replacing cached results", async () => {
	const store = new MysqlQueryResults();
	const batch = store.start("connection", "console");
	const info = {statement: 1, part: 1, columns: ["id"], summary: "orders", autoLimit: 500, readOnly: true};
	const initial = store.addResult(batch, info);
	for (let index = 0; index < 500; index++) store.addRow(batch, initial, [String(index)]);
	const sql = "SELECT id FROM orders ORDER BY id";
	store.setResultQuery(batch, 0, sql, true, replayContext);
	const other = store.addResult(batch, {...info, statement: 2});
	store.addRow(batch, other, ["other"]);
	const [response] = store.complete(batch);
	assert.equal(response?.hasNext, true);
	const replay = {sql, replayToken: response!.replayToken!};
	for (const [page, count] of [[2, 500], [3, 21], [4, 0]] as const) {
		const offset = (page - 1) * 500;
		const result = await store.automaticPage("connection", "console", batch.id, 0, page, replay, async (current, sql) => {
			assert.equal(sql, `SELECT id FROM orders ORDER BY id LIMIT 500 OFFSET ${offset}`);
			const fetched = store.addResult(current, info);
			for (let index = 0; index < count; index++) store.addRow(current, fetched, [String(offset + index)]);
		});
		assert.equal(result?.rows.length, count);
		assert.equal(result?.hasNext, count === 500);
		assert.equal(result?.readOnly, true);
		assert.deepEqual(result?.rows[0], count ? [String(offset)] : undefined);
	}
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 1, 500)?.rows[0], ["0"]);
	assert.deepEqual(store.page("connection", "console", batch.id, 1, 1, 500)?.rows, [["other"]]);
	store.clearResultQueries(batch);
	assert.equal(await store.automaticPage("connection", "console", batch.id, 0, 2, replay, async () => assert.fail("Query must not run")), undefined);
});

test("refreshes only the selected result with its original SQL and leaves cached data intact on failure", async () => {
	const store = new MysqlQueryResults();
	const batch = store.start("connection", "console");
	const first = {statement: 1, part: 1, summary: "orders", columns: ["id"]};
	store.addRow(batch, store.addResult(batch, first), ["old"]);
	const sql = "SELECT id FROM orders LIMIT 600";
	store.setResultQuery(batch, 0, sql, false, replayContext);
	store.addRow(batch, store.addResult(batch, {...first, statement: 2}), ["other"]);
	const [response] = store.complete(batch);
	assert.equal(response?.refreshable, true);
	const replay = {sql, replayToken: response!.replayToken!};

	const secondPage = await store.refresh("connection", "console", batch.id, 0, 3, replay, async (current, sql) => {
		assert.equal(sql, "SELECT id FROM orders LIMIT 600");
		const replacement = store.addResult(current, first);
		for (let i = 0; i < 600; i++) store.addRow(current, replacement, [`new-${i}`]);
	});
	assert.equal(secondPage?.page, 2);
	assert.equal(secondPage?.result.refreshable, true);
	assert.equal(secondPage?.result.rows?.length, 100);
	assert.equal(secondPage?.result.rowCount, 600);
	assert.deepEqual(secondPage?.result.rows?.[0], ["new-500"]);
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 2, 500)?.rows[0], ["new-500"]);
	assert.deepEqual(store.page("connection", "console", batch.id, 1, 1, 500)?.rows, [["other"]]);

	await assert.rejects(() => store.refresh("connection", "console", batch.id, 0, 1, replay, async (current) => {
		store.addRow(current, store.addResult(current, first), ["partial"]);
		throw new Error("refresh failed");
	}), /refresh failed/);
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 1, 500)?.rows[0], ["new-0"]);
	assert.equal(await store.refresh("connection", "console", batch.id, 1, 1, replay, async () => assert.fail("Query must not run")), undefined);
});

test("refreshes the requested automatic offset and falls back to the last page when rows disappear", async () => {
	const store = new MysqlQueryResults();
	const batch = store.start("connection", "console");
	const info = {statement: 1, part: 1, columns: ["id"], summary: "orders", autoLimit: 500};
	const sql = "SELECT id FROM orders ORDER BY id";
	store.addRow(batch, store.addResult(batch, info), ["cached"]);
	store.setResultQuery(batch, 0, sql, true, replayContext);
	const replay = {sql, replayToken: store.complete(batch)[0]!.replayToken!};
	const offsets: number[] = [];
	let total = 2600;
	const read = async (current: typeof batch, sql: string) => {
		const offset = Number(sql.split(" OFFSET ")[1] ?? 0);
		offsets.push(offset);
		const result = store.addResult(current, info);
		for (let index = offset; index < Math.min(total, offset + 500); index++) store.addRow(current, result, [String(index)]);
	};
	const refreshed = await store.refresh("connection", "console", batch.id, 0, 5, replay, read);
	assert.deepEqual(offsets, [2000]);
	assert.equal(refreshed?.page, 5);
	assert.deepEqual(refreshed?.result.rows?.[0], ["2000"]);
	assert.equal(refreshed?.result.hasNext, true);
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 1, 500)?.rows[0], ["cached"]);

	total = 510;
	const clamped = await store.refresh("connection", "console", batch.id, 0, 5, replay, read);
	assert.equal(clamped?.page, 2);
	assert.equal(clamped?.result.rows?.length, 10);
	assert.deepEqual(clamped?.result.rows?.[0], ["500"]);
	assert.equal(clamped?.result.hasNext, false);
	assert.deepEqual((await store.automaticPage("connection", "console", batch.id, 0, 1, replay, read))?.rows[0], ["0"]);

	total = 0;
	const empty = await store.refresh("connection", "console", batch.id, 0, 5, replay, read);
	assert.equal(empty?.page, 1);
	assert.deepEqual(empty?.result.rows, []);
});

test("guides older result tabs to reload before requesting a refresh or another page", async t => {
	const directory = await mkdtemp(join(tmpdir(), "node-tools-old-tab-"));
	const previous = process.env.SQLITE_DIR;
	process.env.SQLITE_DIR = directory;
	const app = Fastify();
	t.after(async () => {
		await app.close();
		closeVaultDb();
		if (previous === undefined) delete process.env.SQLITE_DIR;
		else process.env.SQLITE_DIR = previous;
		await rm(directory, {recursive: true, force: true});
	});
	await app.register(databaseManagerRoutes);
	const url = "/connections/fixture/query/results/" + "a".repeat(32);
	for (const suffix of ["", "/refresh"]) {
		for (const extra of [{}, {sql: "SELECT 1"}]) {
			const response = await app.inject({method: "POST", url: url + suffix,
				headers: {"x-node-tools-database": "1"}, payload: {session: "b".repeat(32), index: 0, page: 1, ...extra}});
			assert.equal(response.json().code, 400);
			assert.match(response.json().message, /重新加载整个页面.*执行/);
		}
	}
});

test("persists workspace tabs and keeps query console history when closing mixed tabs", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "node-tools-database-consoles-"));
	const previousDir = process.env.SQLITE_DIR;
	process.env.SQLITE_DIR = directory;
	const app = Fastify();
	t.after(async () => {
		await app.close();
		closeVaultDb();
		if (previousDir === undefined) delete process.env.SQLITE_DIR;
		else process.env.SQLITE_DIR = previousDir;
		await rm(directory, {recursive: true, force: true});
	});
	app.addHook("onRequest", rejectMcpDatabaseHttp);
	await app.register(databaseManagerRoutes, {prefix: "/databaseManager"});
	const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, payload?: object) =>
		(await app.inject({method, url: `/databaseManager${path}`, headers: {"x-node-tools-database": "1"}, payload})).json();
	const base = "/query-consoles";
	const workspace = "/workspace-tabs";
	const connection = await call("POST", "/connections", {name: "Fixture", host: "127.0.0.1", port: 3306, user: "fixture"});
	assert.equal(connection.code, 200);
	const connectionId = connection.result.id;
	const created = await call("POST", base, {connectionId, sql: "", database: null});
	const second = await call("POST", base, {connectionId, sql: "SELECT 2", database: null});
	assert.equal(created.code, 200);
	assert.equal(second.code, 200);
	const tableTarget = {connectionId, database: "fixture_db", table: "orders"};
	const openedTable = await call("POST", `${workspace}/tables`, tableTarget);
	assert.equal(openedTable.code, 200);
	assert.deepEqual(openedTable.result, {id: openedTable.result.id, ...tableTarget});
	assert.deepEqual((await call("POST", `${workspace}/tables`, tableTarget)).result, openedTable.result);
	const {id, generation} = created.result;
	const name = "订单核对";
	assert.equal(created.result.name, `查询 ${id}`);
	assert.equal((await call("PATCH", `${base}/${id}/name`, {generation, name: " "})).code, 400);
	assert.equal((await call("PATCH", `${base}/${id}/name`, {generation, name: ` ${name} `})).code, 200);
	const script = "  SELECT 1;\n  SELECT 2;\n";
	assert.equal((await call("PATCH", `${base}/${id}`, {generation, sql: script, database: "fixture_db"})).code, 200);
	closeVaultDb();
	const reopenedDb = (await call("GET", base)).result;
	assert.deepEqual(reopenedDb.map((item: {sql: string}) => item.sql), [script, "SELECT 2"]);
	assert.equal(reopenedDb[0].name, name);
	const reopenedWorkspace = (await call("GET", workspace)).result;
	assert.equal(reopenedWorkspace.length, 3);
	assert.deepEqual(reopenedWorkspace.find(({kind}: {kind: string}) => kind === "table"), {kind: "table", tab: openedTable.result});
	assert.equal((await call("DELETE", `${base}/${id}`)).code, 409);
	assert.equal((await call("POST", `${workspace}/close`, {
		consoles: [{id, generation}, second.result], tableTabs: [openedTable.result.id],
	})).code, 200);
	assert.deepEqual((await call("GET", base)).result, []);
	assert.deepEqual((await call("GET", workspace)).result, []);
	const history = (await call("GET", `${base}/history`)).result;
	assert.deepEqual(history.map((item: {id: number}) => item.id), [second.result.id, id]);
	assert.equal(history[1].preview, script);
	assert.equal(history[1].database, "fixture_db");
	assert.equal(history[1].name, name);
	assert.equal((await call("PATCH", `${base}/${id}/name`, {generation, name: "已关闭"})).code, 409);
	const restored = (await call("POST", `${base}/${id}/reopen`)).result;
	assert.deepEqual(restored, {id, generation: generation + 1, connectionId, sql: script, database: "fixture_db", name});
	assert.equal((await call("PATCH", `${base}/${id}`, {generation, sql: "stale", database: null})).code, 409);
	await call("POST", `${base}/close`, {consoles: [{id, generation}]});
	assert.deepEqual((await call("GET", base)).result, [restored]);
	assert.equal((await call("DELETE", `${base}/${second.result.id}`)).code, 200);
	assert.equal((await call("POST", `${base}/${second.result.id}/reopen`)).code, 404);
	const denied = await app.inject({url: `/databaseManager${base}`, headers: {authorization: "Bearer ntmcp_fixture"}});
	assert.equal(denied.statusCode, 403);
	assert.doesNotMatch(denied.body, /SELECT 1/);
	assert.equal((await app.inject({url: `/databaseManager${workspace}`, headers: {authorization: "Bearer ntmcp_fixture"}})).statusCode, 403);
	const newTable = await call("POST", `${workspace}/tables`, tableTarget);
	assert.equal(newTable.code, 200);
	assert.notEqual(newTable.result.id, openedTable.result.id);
	assert.equal((await call("DELETE", `/connections/${connectionId}`)).code, 200);
	assert.deepEqual((await call("GET", base)).result, []);
	assert.deepEqual((await call("GET", workspace)).result, []);
	assert.equal((await call("POST", `${workspace}/tables`, tableTarget)).code, 404);
	const orphan = (await call("GET", `${base}/history`)).result[0];
	assert.equal(orphan.id, id);
	assert.equal(orphan.connectionName, "Fixture");
	assert.equal(orphan.connectionAvailable, false);
	assert.equal((await call("POST", `${base}/${id}/reopen`)).code, 404);
	assert.equal((await call("DELETE", `${base}/${id}`)).code, 200);
	assert.deepEqual((await call("GET", `${base}/history`)).result, []);
});

test("ROLLBACK TO keeps the transaction open, including WORK and comments", () => {
	const batch = new MysqlQueryBatch("ROLLBACK TO s; rollback work /* partial */ to savepoint s; ROLLBACK; ROLLBACK WORK;");
	assert.equal(batch.next()?.transactionContinues, true);
	assert.equal(batch.next()?.transactionContinues, true);
	assert.equal(batch.next()?.transactionContinues, undefined);
	assert.equal(batch.next()?.transactionContinues, undefined);
});

test("explicit transaction chaining preserves the next transaction", () => {
	const batch = new MysqlQueryBatch("COMMIT WORK AND CHAIN; ROLLBACK AND CHAIN; COMMIT AND NO CHAIN;");
	assert.equal(batch.next()?.transactionContinues, true);
	assert.equal(batch.next()?.transactionContinues, true);
	assert.equal(batch.next()?.transactionContinues, undefined);
});
