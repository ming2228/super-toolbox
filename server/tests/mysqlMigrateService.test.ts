import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	computeWorkTotal,
	isDuplicateObjectError,
	serializeCellValue
} from "../src/utils/mysqlMigrateService.ts";
import type {MigrationSelection} from "../src/types/dbMigrate.js";

describe("computeWorkTotal", () => {
	it("counts schema tables, data tables, and non-table names", () => {
		const selection: MigrationSelection = {
			tables: [
				{name: "a", migrateSchema: true, migrateData: true},
				{name: "b", migrateSchema: true, migrateData: false},
				{name: "c", migrateSchema: false, migrateData: true},
				{name: "d", migrateSchema: false, migrateData: false}
			],
			views: ["v1", "v2"],
			functions: ["f1"],
			procedures: ["p1", "p2"],
			triggers: ["t1"],
			events: ["e1"]
		};
		// schema: a,b (2) + views(2) + functions(1) + procedures(2) + triggers(1) + events(1) + data: a,c (2) = 11
		assert.equal(computeWorkTotal(selection), 11);
	});
});

describe("serializeCellValue", () => {
	it("stringifies plain objects and arrays", () => {
		assert.equal(serializeCellValue({a: 1}), '{"a":1}');
		assert.equal(serializeCellValue([1, "x"]), '[1,"x"]');
	});

	it("leaves Date, null, and primitives unchanged", () => {
		const d = new Date("2020-01-01T00:00:00.000Z");
		assert.equal(serializeCellValue(d), d);
		assert.equal(serializeCellValue(null), null);
		assert.equal(serializeCellValue(42), 42);
		assert.equal(serializeCellValue("hi"), "hi");
	});
});

describe("isDuplicateObjectError", () => {
	it("matches known errno values", () => {
		assert.equal(isDuplicateObjectError({errno: 1050}), true);
		assert.equal(isDuplicateObjectError({errno: 1304}), true);
		assert.equal(isDuplicateObjectError({errno: 1359}), true);
		assert.equal(isDuplicateObjectError({errno: 1539}), true);
		assert.equal(isDuplicateObjectError({errno: 1826}), true);
		assert.equal(isDuplicateObjectError({errno: 1061}), true);
		assert.equal(isDuplicateObjectError({errno: 9999}), false);
	});

	it("matches already exists messages; rejects bare Duplicate column", () => {
		assert.equal(isDuplicateObjectError({message: "Table 't' already exists"}), true);
		assert.equal(isDuplicateObjectError({message: "Table 'x' already exists"}), true);
		assert.equal(isDuplicateObjectError({errno: 1050}), true);
		assert.equal(isDuplicateObjectError({message: "Duplicate column name 'x'"}), false);
		assert.equal(isDuplicateObjectError({message: "Duplicate key name"}), false);
		assert.equal(isDuplicateObjectError({message: "syntax error"}), false);
	});
});
