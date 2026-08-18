import {describe, it} from "node:test";
import assert from "node:assert/strict";
import DatabaseCtor from "better-sqlite3";
import {introspectSqlite} from "../src/utils/sqlIntrospect.ts";

function buildDb(): DatabaseCtor.Database {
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
});
