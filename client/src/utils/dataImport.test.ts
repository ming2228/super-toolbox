import assert from "node:assert/strict";
import test from "node:test";
import {emitDataImportSuccess, subscribeDataImport, type DataImportDetail} from "./dataImport.ts";

test("导入只通知变动的类别一次，覆盖按类别匹配，卸载后不再通知", () => {
	Object.defineProperty(globalThis, "window", {configurable: true, value: new EventTarget()});
	const events: DataImportDetail[] = [];
	const stop = subscribeDataImport("redis", detail => events.push(detail));
	const stopSkipped = subscribeDataImport("mysql", detail => events.push(detail));
	try {
		const skipped = {kind: "mysql", action: "skip", sourceId: "1"} as const;
		const created = {kind: "redis", action: "create", sourceId: "2"} as const;
		emitDataImportSuccess([skipped], []);
		emitDataImportSuccess([skipped, created, {kind: "redis", action: "overwrite", sourceId: "1"},
			{kind: "sql", action: "rename", sourceId: "3", suffix: "-2"}], [
			{kind: "redis", sourceId: "1", name: "redis-local", conflict: true},
			{kind: "mysql", sourceId: "1", name: "mysql-local", conflict: true},
		]);
		stop();
		emitDataImportSuccess([created], []);
		assert.deepEqual(events, [{categories: ["redis", "sql"], overwritten: {redis: ["redis-local"]}}]);
	} finally {
		stop();
		stopSkipped();
		Reflect.deleteProperty(globalThis, "window");
	}
});
