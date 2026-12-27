import assert from "node:assert/strict";
import {test} from "node:test";
import {setImmediate} from "node:timers/promises";
import request from "../http/defaultInstance.ts";
import {DatabaseExportQueue} from "./databaseExportQueue.ts";

test("停止失败只重试原导出任务，不重复执行或下载", async t => {
	const queue = new DatabaseExportQueue(async () => assert.fail("停止后不保存"));
	let attempts = 0;
	const post = t.mock.method(request, "post", async url => {
		if (url.endsWith("/export")) return {success:true, result:{jobId:"same"}};
		assert.ok(url.endsWith("/same/cancel"));
		return ++attempts === 3 ? {success:true} : {success:false,message:"控制连接失败"};
	});
	const task = queue.start({name:"t",connectionId:"c",input:{source:"table",session:"s",database:"db",table:"t"}},
		{format:"json",threads:2},"t.json");
	const id = queue.snapshot()[0].id;
	queue.cancel(id);
	await task;
	queue.setViewing(true);
	queue.clearFinished();
	assert.equal(queue.snapshot()[0]?.id,id);
	queue.removeExpired(id);
	assert.equal(queue.snapshot()[0]?.id,id);
	for (let i=0; i<2; i++) {
		assert.match(queue.snapshot()[0].error!, /控制连接失败/);
		queue.cancel(id);
		queue.cancel(id);
		assert.equal(queue.snapshot()[0].stage,"cancelling");
		await setImmediate();
	}
	assert.equal(queue.snapshot()[0].stage,"cancelled");
	assert.equal(post.mock.callCount(),4);
	queue.clearFinished();
	assert.deepEqual(queue.snapshot(),[]);
});

test("达到上限后显示停止告警，仍可取消，回执失效只能逐条移除本地记录",async t=>{
	const queue = new DatabaseExportQueue(async () => assert.fail("取消后不保存"));
	const stopWarning="无法确认停止，服务端正在重试";
	let stops=0;
	t.mock.method(request,"post",async url=>{
		if (url.endsWith("/export")) return {success:true,result:{jobId:"job"}};
		if (url.endsWith("/progress")) return {success:true,result:{status:"running",rows:1,stopWarning}};
		assert.ok(url.endsWith("/job/cancel"));
		stops++;
		return {success:false,code:410,message:"导出任务已失效，无法确认停止，请核对数据库执行情况"};
	});
	const task=queue.start({name:"t",connectionId:"c",input:{source:"table",session:"s",database:"db",table:"t"}},
		{format:"json",threads:2,limit:1},"t.json");
	await setImmediate();
	const running=queue.snapshot()[0];
	const {id}=running;
	queue.cancel(id);
	await task;
	assert.equal(running.stopWarning,stopWarning);
	assert.equal(running.stage,"running");
	assert.equal(queue.snapshot()[0].stopWarning,undefined);
	assert.equal(queue.snapshot()[0].stopExpired,true);
	queue.cancel(id);
	queue.removeExpired(id);
	assert.equal(queue.snapshot()[0].stage,"cancelling");
	await setImmediate();
	queue.clearFinished();
	assert.equal(queue.snapshot()[0].stage,"failed");
	assert.match(queue.snapshot()[0].error!,/无法确认停止/);
	queue.removeExpired(id);
	assert.deepEqual(queue.snapshot(),[]);
	assert.equal(stops,2);
});

test("自动停止未确认时保留原错误和重试入口，已读历史只裁剪已结束任务", async t => {
	const queue = new DatabaseExportQueue(async () => assert.fail("失败后不保存"));
	const target = {name:"t",connectionId:"c",input:{source:"table",session:"s",database:"db",table:"t"}} as const;
	const options = {format:"json",threads:2} as const;
	let starts = 0;
	let stops = 0;
	t.mock.method(request, "post", async url => {
		if (url.endsWith("/export")) return ++starts === 1
			? {success:true,result:{jobId:"first"}} : {success:false,message:"创建失败"};
		if (url.endsWith("/first/progress")) return {success:false,message:"读取进度失败"};
		assert.ok(url.endsWith("/first/cancel"));
		return ++stops === 3 ? {success:true} : {success:false,message:"停止超时" + stops};
	});
	await queue.start(target,options,"first.json");
	const {id,error} = queue.snapshot()[0];
	assert.match(error!,/读取进度失败/);
	assert.match(error!,/停止超时1/);
	queue.setViewing(true);
	for (let i=0; i<51; i++) await queue.start(target,options,i+".json");
	assert.equal(queue.snapshot().length,51);
	assert.equal(queue.snapshot().at(-1)?.id,id);
	queue.clearFinished();
	assert.equal(queue.snapshot().length,1);
	queue.cancel(id);
	assert.equal(queue.snapshot()[0].error,"读取进度失败");
	await setImmediate();
	assert.match(queue.snapshot()[0].error!,/读取进度失败/);
	assert.match(queue.snapshot()[0].error!,/停止超时2/);
	queue.cancel(id);
	await setImmediate();
	assert.equal(stops,3);
	assert.equal(starts,52);
	assert.equal(queue.snapshot()[0].stage,"failed");
	assert.equal(queue.snapshot()[0].error,"读取进度失败");
	assert.equal(queue.snapshot()[0].retryStop,undefined);
	queue.clearFinished();
	assert.deepEqual(queue.snapshot(),[]);
});
