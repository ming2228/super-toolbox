import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {schemaToDdl, ddlToSchema} from "../core/utils/sqlSchemaDdl.ts";
import type {SqlDialect, SqlSchema} from "../core/utils/sqlTypes.ts";

function baseSchema(): SqlSchema {
	return {
		tables: [
			{
				name: "orders",
				comment: "",
				columns: [
					{name: "id", type: "INT", nullable: false, comment: "", defaultValue: null},
					{name: "user_id", type: "INT", nullable: false, comment: "", defaultValue: null},
					{name: "amount", type: "DECIMAL(10,2)", nullable: false, comment: "", defaultValue: "0"},
					{name: "note", type: "VARCHAR(255)", nullable: true, comment: "", defaultValue: null}
				],
				primaryKey: ["id"],
				indexes: [{name: "idx_orders_user_id", columns: ["user_id"], unique: false}],
				foreignKeys: [
					{
						name: "fk_orders_user",
						columns: ["user_id"],
						refTable: "users",
						refColumns: ["id"],
						onDelete: "CASCADE",
						onUpdate: "RESTRICT"
					}
				]
			},
			{
				name: "users",
				comment: "",
				columns: [
					{name: "id", type: "INT", nullable: false, comment: "", defaultValue: null},
					{name: "email", type: "VARCHAR(255)", nullable: false, comment: "", defaultValue: null},
					{name: "name", type: "VARCHAR(100)", nullable: true, comment: "", defaultValue: null},
					{name: "age", type: "INT", nullable: true, comment: "", defaultValue: "0"}
				],
				primaryKey: ["id"],
				indexes: [
					{name: "uniq_users_email", columns: ["email"], unique: true},
					{name: "idx_users_name", columns: ["name"], unique: false}
				],
				foreignKeys: []
			}
		]
	};
}

function normalize(schema: SqlSchema): SqlSchema {
	return {
		tables: [...schema.tables]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((t) => ({
				...t,
				columns: [...t.columns].sort((a, b) => a.name.localeCompare(b.name)),
				indexes: [...t.indexes].sort((a, b) => a.name.localeCompare(b.name)),
				foreignKeys: [...t.foreignKeys].sort((a, b) => a.name.localeCompare(b.name))
			}))
	};
}

const DIALECTS: SqlDialect[] = ["mysql", "sqlite", "pgsql"];

describe("schemaToDdl / ddlToSchema round trip", () => {
	for (const dialect of DIALECTS) {
		it(`round-trips a multi-table schema for ${dialect}`, () => {
			const schema = baseSchema();
			const ddl = schemaToDdl(schema, dialect);
			assert.equal(typeof ddl, "string");
			assert.match(ddl, /CREATE TABLE/i);
			const back = ddlToSchema(ddl, dialect);
			assert.deepEqual(normalize(back), normalize(schema));
		});
	}

	it("emits blank lines between CREATE TABLE statements", () => {
		const ddl = schemaToDdl(baseSchema(), "mysql");
		const createTableCount = ddl.match(/CREATE TABLE/gi)?.length ?? 0;
		assert.equal(createTableCount, 2);
		assert.match(ddl, /\)[^\n]*;\s*\n\s*\nCREATE TABLE/);
	});

	it("round-trips mysql column and table comments, escaping single quotes", () => {
		const schema: SqlSchema = {
			tables: [
				{
					name: "widgets",
					comment: "widgets' table",
					columns: [
						{name: "id", type: "INT", nullable: false, comment: "", defaultValue: null},
						{
							name: "label",
							type: "VARCHAR(64)",
							nullable: false,
							comment: "user's label",
							defaultValue: null
						}
					],
					primaryKey: ["id"],
					indexes: [],
					foreignKeys: []
				}
			]
		};
		const ddl = schemaToDdl(schema, "mysql");
		assert.match(ddl, /COMMENT 'user''s label'/);
		const back = ddlToSchema(ddl, "mysql");
		assert.deepEqual(normalize(back), normalize(schema));
	});

	it("drops column comments for sqlite", () => {
		const schema: SqlSchema = {
			tables: [
				{
					name: "widgets",
					comment: "",
					columns: [{name: "id", type: "INT", nullable: false, comment: "should be dropped", defaultValue: null}],
					primaryKey: ["id"],
					indexes: [],
					foreignKeys: []
				}
			]
		};
		const ddl = schemaToDdl(schema, "sqlite");
		assert.doesNotMatch(ddl, /COMMENT/i);
		const back = ddlToSchema(ddl, "sqlite");
		assert.equal(back.tables[0].columns[0].comment, "");
	});

	it("generates a fallback name for an unnamed inline index", () => {
		const ddl = `
CREATE TABLE \`t\` (
	\`id\` int NOT NULL,
	\`a\` int NOT NULL,
	PRIMARY KEY (\`id\`),
	KEY (\`a\`)
);`;
		const schema = ddlToSchema(ddl, "mysql");
		assert.equal(schema.tables[0].indexes.length, 1);
		assert.equal(schema.tables[0].indexes[0].name, "idx_t_a");
		assert.equal(schema.tables[0].indexes[0].columns[0], "a");
	});

	it("does not put primary key columns into indexes", () => {
		const schema = baseSchema();
		for (const dialect of DIALECTS) {
			const back = ddlToSchema(schemaToDdl(schema, dialect), dialect);
			for (const table of back.tables) {
				for (const index of table.indexes) {
					for (const col of index.columns) {
						assert.equal(table.primaryKey.includes(col), false);
					}
				}
			}
		}
	});

	it("keeps an index whose columns are only a subset (not equal) of a composite primary key", () => {
		const ddl = `
CREATE TABLE \`t\` (
	\`a\` int NOT NULL,
	\`b\` int NOT NULL,
	PRIMARY KEY (\`a\`, \`b\`),
	KEY \`idx_t_a\` (\`a\`)
);`;
		const schema = ddlToSchema(ddl, "mysql");
		assert.deepEqual(schema.tables[0].primaryKey, ["a", "b"]);
		assert.equal(schema.tables[0].indexes.length, 1);
		assert.equal(schema.tables[0].indexes[0].name, "idx_t_a");
		assert.deepEqual(schema.tables[0].indexes[0].columns, ["a"]);

		const roundTripDdl = schemaToDdl(schema, "mysql");
		const back = ddlToSchema(roundTripDdl, "mysql");
		assert.deepEqual(back.tables[0].primaryKey, ["a", "b"]);
		assert.equal(back.tables[0].indexes.length, 1);
		assert.deepEqual(back.tables[0].indexes[0].columns, ["a"]);
	});

	it("drops an index that exactly equals the composite primary key", () => {
		const ddl = `
CREATE TABLE \`t\` (
	\`a\` int NOT NULL,
	\`b\` int NOT NULL,
	PRIMARY KEY (\`a\`, \`b\`),
	KEY \`idx_t_ab\` (\`a\`, \`b\`)
);`;
		const schema = ddlToSchema(ddl, "mysql");
		assert.equal(schema.tables[0].indexes.length, 0);
	});

	it("throws a 400 error with parser message for invalid DDL", () => {
		assert.throws(
			() => ddlToSchema("CREATE TABLE (((", "mysql"),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.equal((err as Error & {statusCode?: number}).statusCode, 400);
				assert.match(err.message, /DDL 解析失败/);
				return true;
			}
		);
	});
});
