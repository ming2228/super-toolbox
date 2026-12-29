import assert from "node:assert/strict";
import {test} from "node:test";
import {runDatabaseExport, type DatabaseExportTarget, type ExportProgress} from "../http/databaseExport.ts";
import request from "../http/defaultInstance.ts";
import raw from "../http/rawInstance.ts";
import {saveDownload} from "../utils/saveDownload.ts";
import {DatabaseExportQueue, exportIndicator} from "./databaseExportQueue.ts";

const table: DatabaseExportTarget = {
	name: "orders", connectionId: "shared/a",
	input: {source: "table", session: "session", database: "db", table: "orders", filterColumn: "name", filter: "a&b"}
};
const query: DatabaseExportTarget = {
	name: "查询结果-2", connectionId: "shared/a", manualLimit: true,
	input: {source: "query", session: "session", index: 1, batchId: "batch", sql: "SELECT * FROM t LIMIT 20 OFFSET 7", replayToken: "ticket"}
};
const base = "/databaseManager/connections/shared%2Fa/export";
const job = base + "/job%2F1";
const started = {success: true, result: {jobId: "job/1"}};
const done = {success: true, result: {status: "done", rows: 123, elapsedMs: 54}};
const options = {format: "xlsx", threads: 6} as const;
const headers = {"X-Super-Toolbox-Database": "1"};

test("本机仅在服务支持时直接保存，远端浏览器继续下载二进制文件", async t => {
	const location = {hostname:"127.0.0.1"};
	Object.assign(globalThis, {window:{location}});
	t.after(() => {Reflect.deleteProperty(globalThis,"window");});
	const post = t.mock.method(request,"post",async url => {
		if (url === base) return {success:true,result:{jobId:"job/1",localSave:true}};
		if (url.endsWith("/progress")) return done;
		return {success:true,result:{name:"t (1).csv",id:42}};
	});
	const download = t.mock.method(raw,"post",async () => ({
		status:200,headers:{"content-type":"application/octet-stream"},data:new Blob(["sample"])}));
	const save = t.mock.fn(async () => "browser" as const);
	const queue = new DatabaseExportQueue(save);
	await queue.start(table,{format:"csv",threads:1},"t.csv");
	assert.equal(queue.snapshot()[0].filename,"t (1).csv");
	assert.equal(queue.snapshot()[0].file?.recordId,42);
	assert.deepEqual(post.mock.calls[2].arguments.slice(0,2), [job+"/download",{localFile:"t.csv"}]);
	assert.equal(download.mock.callCount(),0);
	assert.equal(save.mock.callCount(),0);
	location.hostname="toolbox.test";
	await queue.start(table,{format:"csv",threads:1},"remote.csv");
	assert.equal(queue.snapshot()[0].stage,"success");
	assert.equal(download.mock.callCount(),1);
	assert.equal(save.mock.callCount(),1);
	assert.equal(post.mock.callCount(),5);
});

test("本机网页仅保存一次并按记录定位，导入防重复、失败可重试、清除释放", async t => {
	Object.assign(globalThis, {window: {location: {hostname: "localhost"}}});
	t.after(() => { Reflect.deleteProperty(globalThis, "window"); });
	const post = t.mock.method(request, "post", async url => url === base ? started :
		url.endsWith("/progress") ? done : url.endsWith("/save") ? {success: true, result: {id: 12, name: "a.json"}} : {success: true});
	const blob = new Blob(["[]"], {type: "application/octet-stream"});
	const download = t.mock.method(raw, "post", async () => ({status: 200, headers: {}, data: blob}));
	const queue = new DatabaseExportQueue(saveDownload);
	await queue.start(query, {format: "json", threads: 1}, "a.json");
	const {id} = queue.snapshot()[0];
	assert.equal(await queue.useFile(id), true);
	assert.equal(post.mock.calls[2].arguments[0], "/databaseManager/localExport/save");
	assert.deepEqual(post.mock.calls[3].arguments, ["/databaseManager/localExport/reveal", {id: 12}]);
	const pending = Promise.withResolvers<void>();
	const first = queue.useFile(id, () => pending.promise);
	assert.equal(queue.snapshot()[0].action, "import");
	queue.clearFinished();
	assert.equal(await queue.useFile(id, async () => assert.fail("重复导入")), false);
	pending.reject(new Error("导入失败"));
	await assert.rejects(first, /导入失败/);
	assert.equal(queue.snapshot()[0].stage, "success");
	assert.equal(queue.snapshot()[0].action, undefined);
	assert.equal(await queue.useFile(id, async (file, name) => {
		assert.equal(file, blob);
		assert.equal(name, "a.json");
	}), true);
	queue.clearFinished();
	assert.equal(await queue.useFile(id), false);
	assert.equal(post.mock.callCount(), 4);
	assert.equal(download.mock.callCount(), 1);
});

test("桌面定位实际保存的下载记录，非 JSON 不保留文件内容，销毁后无法访问", async t => {
	Object.assign(globalThis, {window: {superToolboxDesktop: true, dispatchEvent() {}}});
	t.after(() => { Reflect.deleteProperty(globalThis, "window"); });
	const post = t.mock.method(request, "post", async url => {
		if (url === base) return started;
		if (url.endsWith("/progress")) return done;
		if (url === "/appDownloads/save") return {success: true, result: {id: 42, name: "a (1).xlsx"}};
		return {success: false, message: "文件已移动"};
	});
	t.mock.method(raw, "post", async () => ({status: 200, headers: {"content-type": "application/octet-stream"}, data: new Blob()}));
	const queue = new DatabaseExportQueue(saveDownload);
	await queue.start(query, options, "a.xlsx");
	const task = queue.snapshot()[0];
	assert.equal(task.filename, "a (1).xlsx");
	assert.equal(task.file?.blob, undefined);
	await assert.rejects(queue.useFile(task.id), /文件已移动/);
	assert.deepEqual(post.mock.calls.at(-1)?.arguments, ["/appDownloads/reveal", {id: 42}]);
	assert.equal(queue.snapshot()[0].action, undefined);
	queue.dispose();
	assert.equal(await queue.useFile(task.id), false);
});

test("桌面 JSON 可以在定位后直接导入实际保存的同名副本", async t => {
	Object.assign(globalThis, {window: {superToolboxDesktop: true}});
	t.after(() => { Reflect.deleteProperty(globalThis, "window"); });
	const post = t.mock.method(request, "post", async url => url === base ? started :
		url.endsWith("/progress") ? done : {success: true});
	const blob = new Blob(["[]"], {type: "application/octet-stream"});
	t.mock.method(raw, "post", async () => ({status: 200, headers: {}, data: blob}));
	const queue = new DatabaseExportQueue(async (file, _name, _kind, onSaved) => {
		assert.equal(file, blob);
		onSaved?.({id: 24, name: "a (2).json"});
		return "saved";
	});
	await queue.start(table, {format: "json", threads: 1}, "a.json");
	const {id} = queue.snapshot()[0];
	assert.equal(await queue.useFile(id), true);
	assert.deepEqual(post.mock.calls.at(-1)?.arguments, ["/appDownloads/reveal", {id: 24}]);
	assert.equal(await queue.useFile(id, async (file, filename) => {
		assert.equal(file, blob);
		assert.equal(filename, "a (2).json");
	}), true);
	assert.equal(post.mock.callCount(), 3);
});

test("表导出保留生效的筛选及行数，按序获取进度并直接传递二进制文件", async t => {
	const controller = new AbortController();
	const statuses: ExportProgress[] = [];
	const post = t.mock.method(request, "post", async (url, body, config) => {
		assert.deepEqual(config.headers, headers);
		if (url === base) {
			assert.deepEqual(body, {...table.input, ...options, limit: 123});
			return started;
		}
		assert.equal(url, job + "/progress");
		assert.deepEqual(body, statuses.length ? {omitSql: true} : {});
		assert.equal(config.signal, controller.signal);
		return statuses.length ? done : {success: true, result: {status: "running", rows: 100, totalRows: 123,
			sql: "SELECT * FROM orders LIMIT 123", elapsedMs: 40}};
	});
	const file = new Blob(["binary"]);
	t.mock.method(file, "text", () => assert.fail("不应将导出文件转为字符串"));
	t.mock.method(raw, "post", async (url, body, config) => {
		assert.equal(url, job + "/download");
		assert.deepEqual(body, {});
		assert.deepEqual(config.headers, headers);
		assert.equal(config.signal, controller.signal);
		assert.equal(config.responseType, "blob");
		return {status: 200, headers: {"content-type": "application/octet-stream"}, data: file};
	});
	const result = await runDatabaseExport(table, {...options, limit: 123}, controller.signal, value => statuses.push(value));
	assert.equal(result, file);
	assert.deepEqual(statuses.map(({status}) => status), ["running", "done"]);
	assert.equal(statuses[1].sql, "SELECT * FROM orders LIMIT 123");
	assert.equal(post.mock.callCount(), 3);
});

test("空结果缺少字段配置时保留手写 LIMIT 和 OFFSET，独立传递导出上限", async t => {
	const post = t.mock.method(request, "post", async url => url === base ? started : done);
	const file = new Blob(['{"columns":[],"rows":[]}'], {type: "application/octet-stream"});
	t.mock.method(raw, "post", async () => ({status: 200, headers: {}, data: file}));
	const result = await runDatabaseExport(query, {format: "json", threads: 1, limit: 10}, new AbortController().signal, () => {});
	assert.deepEqual(post.mock.calls[0].arguments[1], {...query.input, format: "json", threads: 1, outputLimit: 10});
	assert.equal(result, file);
	await runDatabaseExport(query, options, new AbortController().signal, () => {});
	assert.deepEqual(post.mock.calls[2].arguments[1], {...query.input, ...options});
});

test("取消正在创建的任务时，等待任务编号并使用独立请求释放任务", async t => {
	const controller = new AbortController();
	const post = t.mock.method(request, "post", async url => url === base ? started : {success: true, result: null});
	const task = runDatabaseExport(table, {format: "csv", threads: 2}, controller.signal, () => {});
	controller.abort();
	await assert.rejects(task, {name: "AbortError"});
	assert.deepEqual(post.mock.calls.map(({arguments: [url]}) => url), [base, job + "/cancel"]);
	assert.deepEqual(post.mock.calls[0].arguments[1], {...table.input, format: "csv", threads: 2});
	assert.equal(post.mock.calls[1].arguments[2].signal, undefined);
});

test("导出中取消会结束轮询，清理任务且不下载部分结果", async t => {
	const controller = new AbortController();
	const post = t.mock.method(request, "post", async url => {
		if (url === base) return started;
		if (url === job + "/cancel") return {success: true, result: null};
		return {success: true, result: {status: "running", rows: 50, elapsedMs: 43}};
	});
	const download = t.mock.method(raw, "post", () => assert.fail("取消后不可继续下载"));
	const task = runDatabaseExport(table, options, controller.signal, () => queueMicrotask(() => controller.abort()));
	await assert.rejects(task, {name: "AbortError"});
	assert.deepEqual(post.mock.calls.map(({arguments: [url]}) => url), [base, job + "/progress", job + "/cancel"]);
	assert.equal(download.mock.callCount(), 0);
});

test("进度请求失败时清理任务并保留原始错误", async t => {
	const post = t.mock.method(request, "post", async url => {
		if (url === base) return started;
		if (url === job + "/cancel") return {success: false, message: "任务已失效"};
		return {success: false, message: "获取进度超时"};
	});
	await assert.rejects(runDatabaseExport(table, options, new AbortController().signal, () => {}), /获取进度超时/);
	assert.equal(post.mock.calls.at(-1)?.arguments[0], job + "/cancel");
});

test("下载时解析服务端的 JSON 错误并释放任务", async t => {
	const post = t.mock.method(request, "post", async url => url === base ? started : done);
	t.mock.method(raw, "post", async () => ({
		status: 403, headers: {"content-type": "application/json; charset=utf-8"},
		data: new Blob(['{"success":false,"message":"授权已失效"}'])
	}));
	await assert.rejects(runDatabaseExport(table, options, new AbortController().signal, () => {}), /授权已失效/);
	assert.equal(post.mock.calls.at(-1)?.arguments[0], job + "/cancel");
});

test("拒绝超过 6 线程及无效行数，避免发起导出", async t => {
	const post = t.mock.method(request, "post");
	const run = (threads: number, limit?: number) =>
		runDatabaseExport(table, {...options, threads, limit}, new AbortController().signal, () => {});
	for (const count of [0, 1.5, 7]) await assert.rejects(run(count), /线程数/);
	for (const limit of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(run(6, limit), /正整数/);
	assert.equal(post.mock.callCount(), 0);
});

test("后台导出互不阻塞，全部结束后未读失败优先，查看后清除提醒", async t => {
	const queue = new DatabaseExportQueue(async () => "browser");
	const indicator = () => exportIndicator(queue.snapshot());
	let index = 0;
	t.mock.method(request, "post", async url => {
		if (url === base) return {success: true, result: {jobId: String(++index)}};
		if (url.endsWith("/1/progress")) return {success: false, message: "读取失败"};
		if (url.endsWith("/cancel")) return {success: true};
		return {...done, result: {...done.result, totalRows: 123, sql: "SELECT * FROM orders LIMIT 123"}};
	});
	const file = new Blob(["test"]);
	const pending = Promise.withResolvers<void>();
	t.mock.method(raw, "post", async () => {
		await pending.promise;
		return {status: 200, headers: {"content-type": "application/octet-stream"}, data: file};
	});
	const first = queue.start(query, options, "a.xlsx");
	const second = queue.start(table, options, "b.xlsx");
	await first;
	assert.equal(indicator(), "running");
	assert.equal(queue.snapshot()[1].error, "读取失败");
	assert.equal(queue.snapshot()[0].totalRows, 123);
	assert.equal(queue.snapshot()[0].sql, "SELECT * FROM orders LIMIT 123");
	assert.equal(queue.snapshot()[0].filter, "name 包含「a&b」");
	pending.resolve();
	await second;
	assert.equal(indicator(), "failed");
	queue.setViewing(true);
	assert.equal(indicator(), undefined);
	await queue.start(table, options, "c.xlsx");
	queue.setViewing(false);
	assert.equal(indicator(), undefined);
	await queue.start(query, options, "d.xlsx");
	assert.equal(indicator(), "success");
	queue.setViewing(true);
	assert.equal(indicator(), undefined);
	queue.clearFinished();
	assert.deepEqual(queue.snapshot(), []);
});

test("列表按任务取消，未完成的任务保留，取消不触发失败提醒", async t => {
	const queue = new DatabaseExportQueue(async () => assert.fail("取消后不保存"));
	let index = 0;
	const post = t.mock.method(request, "post", async url => url === base ?
		{success: true, result: {jobId: String(++index)}} : {success: true});
	const first = queue.start(query, options, "a.xlsx");
	const second = queue.start(table, options, "b.xlsx");
	queue.cancel(queue.snapshot()[1].id);
	assert.equal(queue.snapshot()[1].stage, "cancelling");
	assert.equal(queue.snapshot()[0].stage, "running");
	queue.cancel(queue.snapshot()[0].id);
	await Promise.all([first, second]);
	assert.deepEqual(queue.snapshot().map(t => t.stage), ["cancelled", "cancelled"]);
	assert.deepEqual(post.mock.calls.slice(2).map(c => c.arguments[0]), [base + "/1/cancel", base + "/2/cancel"]);
	assert.equal(exportIndicator(queue.snapshot()), undefined);
});

test("导出上限仅按查询行数下推，手写 LIMIT 不覆盖，普通字段无需浏览器往返",async t=>{
	const post=t.mock.method(request,"post",async url=>url===base ? started : done);
	t.mock.method(raw,"post",async()=>({status:200,headers:{"content-type":"application/octet-stream"},data:new Blob()}));
	const plan = {fields:[{name:"a",type:"int"},{name:"b",type:"varchar"}],
		columns:[{index:1,alias:"新名称",selected:true},{index:0,alias:"a",selected:false}],
		discardFilterErrors:true,keepTransformErrors:false};
	for (const [target,limitBy,pushed] of [[table,"filtered",false],[table,"query",true],[query,"query",false]] as const) {
		const i=post.mock.callCount();
		await runDatabaseExport(target,{...options,limit:7,plan:{...plan,limitBy}},new AbortController().signal,()=>{});
		assert.equal(post.mock.callCount(),i+2);
		assert.deepEqual(post.mock.calls[i].arguments[1],{...target.input,...options,...(pushed?{limit:7}:{}),
			processing:{columns:["新名称"],sourceColumns:["a","b"],sourceTypes:["int","varchar"],limit:7,limitBy,projection:[1]}});
	}
});
