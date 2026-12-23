import {test} from "node:test";
import assert from "node:assert/strict";
import {normalizeDatabaseCellValue} from "./databaseCellValues.ts";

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
