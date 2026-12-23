import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	computeMappingsWorkTotal,
	computeWorkTotal,
	countUniqueMissingTargets,
	filterUserDatabases,
	isDuplicateObjectError,
	isSameMysqlDatabase,
	isSameMysqlServer,
	isValidMysqlDatabaseName,
	mappingHasForbiddenSelfDataCopy,
	normalizeMysqlHost,
	serializeCellValue,
	withDatabase
} from "../core/utils/mysqlMigrateService.ts";
import type {DbMapping, MigrationSelection, MysqlConnectionConfig, MysqlServerConfig} from "../core/types/dbMigrate.js";

describe("filterUserDatabases", () => {
	it("drops system schemas", () => {
		assert.deepEqual(
			filterUserDatabases(["mysql", "app", "sys", "information_schema", "ok"]),
			["app", "ok"]
		);
	});
});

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

describe("isSameMysqlDatabase", () => {
	const base = (over: Partial<MysqlConnectionConfig> = {}): MysqlConnectionConfig => ({
		host: "127.0.0.1",
		port: 3306,
		user: "root",
		password: "x",
		database: "db1",
		...over
	});

	it("normalizes loopback hosts", () => {
		assert.equal(normalizeMysqlHost("127.0.0.1"), "localhost");
		assert.equal(normalizeMysqlHost("LOCALHOST"), "localhost");
		assert.equal(normalizeMysqlHost("::1"), "localhost");
		assert.equal(normalizeMysqlHost("db.example.com"), "db.example.com");
	});

	it("detects same schema across localhost aliases", () => {
		assert.equal(isSameMysqlDatabase(base({host: "localhost"}), base({host: "127.0.0.1"})), true);
		assert.equal(isSameMysqlDatabase(base(), base({port: undefined})), true);
		assert.equal(isSameMysqlDatabase(base(), base({database: "other"})), false);
		assert.equal(isSameMysqlDatabase(base(), base({port: 3307})), false);
		assert.equal(isSameMysqlDatabase(base(), base({host: "192.168.1.1"})), false);
	});
});

describe("isValidMysqlDatabaseName", () => {
	it("accepts alnum underscore dollar up to 64", () => {
		assert.equal(isValidMysqlDatabaseName("bzg_test_v1"), true);
		assert.equal(isValidMysqlDatabaseName("A$1"), true);
		assert.equal(isValidMysqlDatabaseName(""), false);
		assert.equal(isValidMysqlDatabaseName("bad-name"), false);
		assert.equal(isValidMysqlDatabaseName("a".repeat(65)), false);
	});
});

describe("isSameMysqlServer", () => {
	const s = (over: Partial<MysqlServerConfig> = {}): MysqlServerConfig => ({
		host: "127.0.0.1",
		port: 3306,
		user: "root",
		password: "x",
		...over
	});
	it("treats localhost aliases as same server", () => {
		assert.equal(isSameMysqlServer(s({host: "localhost"}), s({host: "127.0.0.1"})), true);
		assert.equal(isSameMysqlServer(s(), s({port: 3307})), false);
	});
});

describe("countUniqueMissingTargets", () => {
	it("dedupes shared missing target names", () => {
		assert.equal(countUniqueMissingTargets(["newdb", "newdb"]), 1);
		assert.equal(countUniqueMissingTargets(["a", "b", "a"]), 2);
		assert.equal(countUniqueMissingTargets([]), 0);
		assert.equal(countUniqueMissingTargets(["only"]), 1);
	});
});

describe("withDatabase / computeMappingsWorkTotal", () => {
	it("attaches database", () => {
		const c = withDatabase({host: "h", user: "u", password: "p"}, "db1");
		assert.equal(c.database, "db1");
		assert.equal(c.host, "h");
	});
	it("sums selection totals plus createDbCount", () => {
		const emptySel = {
			tables: [{name: "t", migrateSchema: true, migrateData: false}],
			views: [] as string[],
			procedures: [] as string[],
			functions: [] as string[],
			triggers: [] as string[],
			events: [] as string[]
		};
		const mappings: DbMapping[] = [
			{sourceDatabase: "a", targetDatabase: "a2", selection: emptySel},
			{sourceDatabase: "b", targetDatabase: "b2", selection: emptySel}
		];
		assert.equal(computeMappingsWorkTotal(mappings, 1), 3); // 1+1 schemas + 1 create
	});
	it("uses unique createDbCount when mappings share a target", () => {
		const emptySel = {
			tables: [{name: "t", migrateSchema: true, migrateData: false}],
			views: [] as string[],
			procedures: [] as string[],
			functions: [] as string[],
			triggers: [] as string[],
			events: [] as string[]
		};
		const mappings: DbMapping[] = [
			{sourceDatabase: "a", targetDatabase: "newdb", selection: emptySel},
			{sourceDatabase: "b", targetDatabase: "newdb", selection: emptySel}
		];
		const createDbCount = countUniqueMissingTargets(["newdb", "newdb"]);
		assert.equal(createDbCount, 1);
		assert.equal(computeMappingsWorkTotal(mappings, createDbCount), 3); // 1+1 schemas + 1 create
	});
});

describe("mappingHasForbiddenSelfDataCopy", () => {
	const server = (over: Partial<MysqlServerConfig> = {}): MysqlServerConfig => ({
		host: "127.0.0.1",
		port: 3306,
		user: "root",
		password: "x",
		...over
	});
	const sel = (migrateData: boolean): MigrationSelection => ({
		tables: [{name: "t", migrateSchema: true, migrateData}],
		views: [],
		procedures: [],
		functions: [],
		triggers: [],
		events: []
	});

	it("true when same server, same db name, and migrateData", () => {
		const m: DbMapping = {
			sourceDatabase: "app",
			targetDatabase: "app",
			selection: sel(true)
		};
		assert.equal(mappingHasForbiddenSelfDataCopy(server(), server({host: "localhost"}), m), true);
	});

	it("false when databases differ", () => {
		const m: DbMapping = {
			sourceDatabase: "app",
			targetDatabase: "app_copy",
			selection: sel(true)
		};
		assert.equal(mappingHasForbiddenSelfDataCopy(server(), server(), m), false);
	});

	it("false when same db but schema-only", () => {
		const m: DbMapping = {
			sourceDatabase: "app",
			targetDatabase: "app",
			selection: sel(false)
		};
		assert.equal(mappingHasForbiddenSelfDataCopy(server(), server(), m), false);
	});

	it("false when different servers even with same db name", () => {
		const m: DbMapping = {
			sourceDatabase: "app",
			targetDatabase: "app",
			selection: sel(true)
		};
		assert.equal(
			mappingHasForbiddenSelfDataCopy(server(), server({host: "192.168.1.1"}), m),
			false
		);
	});
});
