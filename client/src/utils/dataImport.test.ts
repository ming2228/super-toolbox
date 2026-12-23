import {saveRequestTabs, readRequestTabs} from "../components/httpClient/requestTabs.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {applyBatchRename, initialImportActions, emitDataImportSuccess, subscribeDataImport, type DataImportDetail} from "./dataImport.ts";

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

test("仅 HTTP 实际导入时清空旧请求标签，并在通知前完成", () => {
	const storage = new Map<string, string>();
	Object.defineProperty(globalThis, "window", {configurable: true, value: new EventTarget()});
	Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => storage.set(key, value),
	}});
	const events: string[][] = [];
	const stop = subscribeDataImport("http", () => events.push(readRequestTabs().keys));
	const stopRedis = subscribeDataImport("redis", () => events.push(["redis"]));
	try {
		const workspace = {kind: "http", sourceId: "workspace"} as const;
		const tabs = {keys: ["request:1"], activeKey: "request:1"};
		saveRequestTabs(tabs);
		emitDataImportSuccess([{...workspace, action: "skip"}, {kind: "json", action: "create", sourceId: "1"}], []);
		assert.deepEqual(readRequestTabs(), tabs);
		for (const action of ["create", "overwrite"] as const) {
			saveRequestTabs(tabs);
			emitDataImportSuccess([{...workspace, action}], []);
			assert.equal(readRequestTabs().activeKey, null);
		}
		assert.deepEqual(events, [[], []]);
	} finally {
		stop();
		stopRedis();
		Reflect.deleteProperty(globalThis, "window");
		Reflect.deleteProperty(globalThis, "localStorage");
	}
});

test("混合备份批量改名保留 HTTP 默认跳过、整体覆盖和新建选项", () => {
	const http = {kind: "http", sourceId: "workspace", name: "HTTP 客户端工作区", conflict: true} as const;
	const sql = {kind: "sql", sourceId: "1", name: "SQL", conflict: true} as const;
	const items = [http, sql];
	const initial = initialImportActions(items);
	assert.deepEqual(applyBatchRename(items, initial), {"http:workspace": "skip", "sql:1": "rename"});
	assert.equal(applyBatchRename(items, {...initial, "http:workspace": "overwrite"})["http:workspace"], "overwrite");
	const fresh = [{...http, conflict: false}, sql];
	assert.equal(applyBatchRename(fresh, initialImportActions(fresh))["http:workspace"], "create");
});
