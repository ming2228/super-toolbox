import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync as DatabaseCtor} from "node:sqlite";
import {introspectSqlite, introspectMysql, introspectPgsql, type SqlRowsQuery} from "../core/utils/sqlIntrospect.ts";

function buildDb(): DatabaseCtor {
	const db = new DatabaseCtor(":memory:");
	db.exec(`
		CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
		CREATE TABLE orders (
			id INTEGER PRIMARY KEY,
			user_id INTEGER NOT NULL,
			UNIQUE (user_id),
			FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		);
		CREATE INDEX idx_users_name ON users(name);
	`);
	return db;
}

describe("introspectSqlite", () => {
	it("reads tables, columns, primary keys, indexes and foreign keys", () => {
		const db = buildDb();
		const schema = introspectSqlite(db);

		const tableNames = schema.tables.map((t) => t.name).sort();
		assert.deepEqual(tableNames, ["orders", "users"]);

		const users = schema.tables.find((t) => t.name === "users")!;
		assert.deepEqual(users.primaryKey, ["id"]);
		const userColumnNames = users.columns.map((c) => c.name).sort();
		assert.deepEqual(userColumnNames, ["id", "name"]);
		const nameCol = users.columns.find((c) => c.name === "name")!;
		assert.equal(nameCol.nullable, false);

		const userIndexNames = users.indexes.map((i) => i.name);
		assert.deepEqual(userIndexNames, ["idx_users_name"]);
		const userNameIndex = users.indexes.find((i) => i.name === "idx_users_name")!;
		assert.deepEqual(userNameIndex.columns, ["name"]);
		assert.equal(userNameIndex.unique, false);

		for (const index of users.indexes) {
			for (const col of index.columns) {
				assert.equal(users.primaryKey.includes(col), false);
			}
		}

		const orders = schema.tables.find((t) => t.name === "orders")!;
		assert.deepEqual(orders.primaryKey, ["id"]);

		for (const index of orders.indexes) {
			for (const col of index.columns) {
				assert.equal(orders.primaryKey.includes(col), false);
			}
		}

		assert.equal(orders.foreignKeys.length, 1);
		const fk = orders.foreignKeys[0];
		assert.deepEqual(fk.columns, ["user_id"]);
		assert.equal(fk.refTable, "users");
		assert.deepEqual(fk.refColumns, ["id"]);
		assert.equal(fk.onDelete, "CASCADE");
	});

	it("skips internal sqlite_% tables", () => {
		const db = buildDb();
		const schema = introspectSqlite(db);
		const names = schema.tables.map((t) => t.name);
		assert.ok(!names.some((n) => n.startsWith("sqlite_")));
	});

	it("keeps a UNIQUE(col) autoindex with a stable name, but drops the composite primary key autoindex", () => {
		const db = new DatabaseCtor(":memory:");
		db.exec(`
			CREATE TABLE orders (
				a INTEGER NOT NULL,
				b INTEGER NOT NULL,
				code TEXT NOT NULL,
				PRIMARY KEY (a, b),
				UNIQUE (code)
			);
		`);
		const schema = introspectSqlite(db);
		const orders = schema.tables.find((t) => t.name === "orders")!;

		assert.deepEqual(orders.primaryKey, ["a", "b"]);
		assert.equal(orders.indexes.length, 1);
		assert.equal(orders.indexes[0].name, "uq_orders_code");
		assert.deepEqual(orders.indexes[0].columns, ["code"]);
		assert.equal(orders.indexes[0].unique, true);
		assert.ok(!orders.indexes.some((i) => i.name.startsWith("sqlite_autoindex_")));
	});
});

describe("introspectMysql", () => {
	it("uses bound schema and never runs user SQL", async () => {
		const calls: string[] = [];
		const query: SqlRowsQuery = async (sql, params) => {
			calls.push(sql);
			assert.equal(params[0], "shop");
			if (/TABLES/i.test(sql)) {
				return [{TABLE_NAME: "users", TABLE_COMMENT: ""}];
			}
			if (/COLUMNS/i.test(sql)) {
				return [
					{
						TABLE_NAME: "users",
						COLUMN_NAME: "id",
						COLUMN_TYPE: "int",
						IS_NULLABLE: "NO",
						COLUMN_COMMENT: "",
						COLUMN_DEFAULT: null,
						COLUMN_KEY: "PRI"
					}
				];
			}
			if (/STATISTICS/i.test(sql)) return [];
			if (/KEY_COLUMN_USAGE/i.test(sql) || /REFERENTIAL/i.test(sql)) return [];
			throw new Error("unexpected sql: " + sql);
		};
		const schema = await introspectMysql(query, "shop");
		assert.equal(schema.tables[0].name, "users");
		assert.equal(schema.tables[0].primaryKey[0], "id");
		assert.equal(calls.some((s) => /FROM orders/i.test(s)), false);
	});

	it("builds indexes and foreign keys from STATISTICS / KEY_COLUMN_USAGE / REFERENTIAL_CONSTRAINTS", async () => {
		const calls: string[] = [];
		const query: SqlRowsQuery = async (sql, params) => {
			calls.push(sql);
			assert.equal(params[0], "shop");
			if (/TABLES/i.test(sql)) {
				return [{TABLE_NAME: "orders", TABLE_COMMENT: "order table"}];
			}
			if (/COLUMNS/i.test(sql)) {
				return [
					{
						TABLE_NAME: "orders",
						COLUMN_NAME: "id",
						COLUMN_TYPE: "int",
						IS_NULLABLE: "NO",
						COLUMN_COMMENT: "",
						COLUMN_DEFAULT: null,
						COLUMN_KEY: "PRI"
					},
					{
						TABLE_NAME: "orders",
						COLUMN_NAME: "user_id",
						COLUMN_TYPE: "int",
						IS_NULLABLE: "NO",
						COLUMN_COMMENT: "",
						COLUMN_DEFAULT: null,
						COLUMN_KEY: ""
					}
				];
			}
			if (/STATISTICS/i.test(sql)) {
				return [
					{
						TABLE_NAME: "orders",
						INDEX_NAME: "idx_orders_user",
						COLUMN_NAME: "user_id",
						SEQ_IN_INDEX: 1,
						NON_UNIQUE: 1
					}
				];
			}
			if (/KEY_COLUMN_USAGE/i.test(sql)) {
				return [
					{
						TABLE_NAME: "orders",
						CONSTRAINT_NAME: "fk_orders_user",
						COLUMN_NAME: "user_id",
						ORDINAL_POSITION: 1,
						REFERENCED_TABLE_NAME: "users",
						REFERENCED_COLUMN_NAME: "id"
					}
				];
			}
			if (/REFERENTIAL/i.test(sql)) {
				return [
					{
						CONSTRAINT_NAME: "fk_orders_user",
						UPDATE_RULE: "CASCADE",
						DELETE_RULE: "SET NULL"
					}
				];
			}
			throw new Error("unexpected sql: " + sql);
		};
		const schema = await introspectMysql(query, "shop");
		const orders = schema.tables.find((t) => t.name === "orders")!;
		assert.equal(orders.comment, "order table");
		assert.deepEqual(orders.indexes, [{name: "idx_orders_user", columns: ["user_id"], unique: false}]);
		assert.equal(orders.foreignKeys.length, 1);
		const fk = orders.foreignKeys[0];
		assert.deepEqual(fk.columns, ["user_id"]);
		assert.equal(fk.refTable, "users");
		assert.deepEqual(fk.refColumns, ["id"]);
		assert.equal(fk.onUpdate, "CASCADE");
		assert.equal(fk.onDelete, "SET NULL");
		assert.equal(calls.some((s) => /FROM orders\b/i.test(s) && !/information_schema/i.test(s)), false);
	});
});

describe("introspectPgsql", () => {
	it("uses bound schema and never runs user SQL", async () => {
		const calls: string[] = [];
		const query: SqlRowsQuery = async (sql, params) => {
			calls.push(sql);
			assert.equal(params[0], "shop");
			if (/information_schema\.tables/i.test(sql)) {
				return [{table_name: "users"}];
			}
			if (/information_schema\.columns/i.test(sql)) {
				return [
					{
						table_name: "users",
						column_name: "id",
						data_type: "integer",
						is_nullable: "NO",
						column_default: null
					}
				];
			}
			if (/table_constraints/i.test(sql)) {
				return [
					{
						table_name: "users",
						constraint_name: "users_pkey",
						constraint_type: "PRIMARY KEY"
					}
				];
			}
			if (/key_column_usage/i.test(sql)) {
				return [
					{
						table_name: "users",
						constraint_name: "users_pkey",
						column_name: "id",
						ordinal_position: 1
					}
				];
			}
			if (/pg_indexes|pg_class|pg_index/i.test(sql)) return [];
			if (/referential_constraints/i.test(sql)) return [];
			if (/constraint_column_usage/i.test(sql)) return [];
			throw new Error("unexpected sql: " + sql);
		};
		const schema = await introspectPgsql(query, "shop");
		assert.equal(schema.tables[0].name, "users");
		assert.equal(schema.tables[0].primaryKey[0], "id");
		assert.equal(calls.some((s) => /FROM orders/i.test(s)), false);
	});

	it("keeps two tables' same-named FK constraint columns separate instead of merging them", async () => {
		// Postgres only requires constraint names to be unique per table, so two different
		// tables can each declare an `fk_uid` foreign key with different columns.
		const query: SqlRowsQuery = async (sql) => {
			if (/information_schema\.tables/i.test(sql)) {
				return [{table_name: "orders"}, {table_name: "invoices"}];
			}
			if (/information_schema\.columns/i.test(sql)) {
				return [
					{table_name: "orders", column_name: "id", data_type: "integer", is_nullable: "NO", column_default: null},
					{
						table_name: "orders",
						column_name: "uid",
						data_type: "integer",
						is_nullable: "NO",
						column_default: null
					},
					{
						table_name: "invoices",
						column_name: "id",
						data_type: "integer",
						is_nullable: "NO",
						column_default: null
					},
					{
						table_name: "invoices",
						column_name: "user_uid",
						data_type: "integer",
						is_nullable: "NO",
						column_default: null
					}
				];
			}
			if (/table_constraints/i.test(sql)) {
				return [
					{table_name: "orders", constraint_name: "fk_uid", constraint_type: "FOREIGN KEY"},
					{table_name: "invoices", constraint_name: "fk_uid", constraint_type: "FOREIGN KEY"}
				];
			}
			if (/key_column_usage/i.test(sql)) {
				return [
					{table_name: "orders", constraint_name: "fk_uid", column_name: "uid", ordinal_position: 1},
					{table_name: "invoices", constraint_name: "fk_uid", column_name: "user_uid", ordinal_position: 1}
				];
			}
			if (/referential_constraints/i.test(sql)) return [];
			throw new Error("unexpected sql: " + sql);
		};

		const schema = await introspectPgsql(query, "shop");
		const orders = schema.tables.find((t) => t.name === "orders")!;
		const invoices = schema.tables.find((t) => t.name === "invoices")!;

		assert.equal(orders.foreignKeys.length, 1);
		assert.deepEqual(orders.foreignKeys[0].columns, ["uid"]);
		assert.equal(invoices.foreignKeys.length, 1);
		assert.deepEqual(invoices.foreignKeys[0].columns, ["user_uid"]);
	});
});
