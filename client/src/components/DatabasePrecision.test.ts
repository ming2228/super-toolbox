import assert from "node:assert/strict";
import {test} from "node:test";
import {normalizeDatabaseCellValue} from "../../../shared/databaseCellValues.ts";
import {databaseCellFilterKey, databaseCellSingleLine, databaseCellText} from "./databaseColumnFilter.tsx";

test("数据库网格展示、筛选和复制粘贴保留长整数及定点小数原文", () => {
	const cases = [
		["bigint", "bigint", "9007199254740992"],
		["bigint", "bigint", "9007199254740993"],
		["bigint", "bigint", "-9223372036854775808"],
		["bigint", "bigint unsigned", "18446744073709551615"],
		["decimal", "decimal(40,20)", "9007199254740993.12345678901234567890"],
		["numeric", "numeric(40,20)", "-0.00000000000000000100"],
	] as const;
	const keys = new Set<string>();
	for (const [dataType, type, value] of cases) {
		const text = databaseCellText(value);
		assert.equal(text, value);
		assert.equal(databaseCellSingleLine(text), value);
		assert.equal(normalizeDatabaseCellValue({dataType, type, nullable: false}, text), value);
		keys.add(databaseCellFilterKey(value));
	}
	assert.equal(keys.size, cases.length);
});
