import {decimal} from "../../../shared/precision.js";
import assert from "node:assert/strict";
import {test} from "node:test";
import {useMemoryStore} from "./memoryStore.js";
import {boundedResult, createRun, persistRun, readDetail, readIterationGaps, readPage, readRun} from "../core/utils/httpClientLoopResults.js";
import {setUserKey, resetToDefaultKey} from "../core/utils/vaultService.js";
import type {LoopRunSnapshot, LoopResult} from "../../../shared/httpClientLoop.js";

const database = useMemoryStore();

function start(id: string, shared?: LoopResult["variables"]): LoopRunSnapshot {
	const snapshot: LoopRunSnapshot = {
		id,requestId:id,caseId:null,state:"running",stopReason:null,startedAt:1,finishedAt:null,
		completed:0,succeeded:0,failed:0,total:1,error:null,rows:[],resultCount:0
	};
	createRun(snapshot, shared);
	return snapshot;
}

function complete(run: LoopRunSnapshot) {
	const result: LoopResult = {
		iteration:1,startedAt:1,durationMs:10,state:"finished",status:200,assertionStatus:"none",
		variables:{id:run.id},postVariables:{},response:null,error:null,truncated:false
	};
	persistRun({...run,state:"finished",completed:1,resultCount:1,succeeded:1,finishedAt:11,stopReason:"count"}, result);
}

test("bounds each iteration without marking a complete response body as truncated", () => {
	const large = "x".repeat(256 * 1024 + 1);
	for (const [body, request, log, upstream, expected] of [
		["{}", large, "", false, false],
		["{}", "", large, false, false],
		[large, "", "", false, true],
		["{}", "", "", true, true]
	] as const) {
		const row: LoopResult = {
			iteration:1,startedAt:1,durationMs:10,state:"finished",status:200,assertionStatus:"none",
			variables:{},postVariables:{},response:null,error:null,truncated:false,
			partialResponse:{body, truncated:upstream, logs:[log], actualRequest:{body:request,method:"POST",url:"",headers:{}}}
		};
		boundedResult(row);
		assert.equal(row.truncated,true);
		assert.equal(row.partialResponse?.truncated,expected);
		if (!expected) assert.equal(row.partialResponse?.body,body);
	}
});

test("pre and post response truncation is tracked independently from the row and main body", () => {
	const large = "x".repeat(256 * 1024);
	const nested = (body: string, request = "", truncated = false) => ({
		body, truncated, status:200, headers:{}, durationMs:1,
		actualRequest:{body:request,method:"POST",url:"",headers:{}}
	});
	const preRequests = [nested("{}", "", true), nested("{}"), nested(large)];
	const postRequests = [nested("abc"), nested("")];
	const row: LoopResult = {
		iteration:1,startedAt:1,durationMs:10,state:"finished",status:200,assertionStatus:"none",
		variables:{},postVariables:{},response:null,error:null,truncated:false,
		partialResponse:{body:"{}", preRequests, postRequests}
	};
	boundedResult(row);
	assert.equal(row.truncated,true);
	assert.equal(row.partialResponse?.truncated,false);
	assert.deepEqual(preRequests.map(item => item.truncated), [true, false, true]);
	assert.deepEqual(postRequests.map(item => item.truncated), [true, false]);
	assert.match(postRequests[0].body, /循环结果已截断/);
});

test("loop snapshots keep exact digits through encrypted storage and native JSON transport", () => {
	const run=start("precision");
	const variables={id:9007199254740993n,amount:decimal("1.234567890123456789"),ordinary:15};
	persistRun({...run,state:"finished",completed:1,resultCount:1,finishedAt:11}, {
		iteration:1,startedAt:1,durationMs:10,state:"finished",status:200,assertionStatus:"none",
		variables,postVariables:variables,response:null,error:null,truncated:false
	});
	const expected={id:"9007199254740993",amount:"1.234567890123456789",ordinary:15};
	assert.deepEqual(readDetail(run.id,1)?.postVariables,expected);
	assert.deepEqual(readPage(run.id,0,1)[0]?.variables,expected);
});

test("retention uses completion order, keeps active tasks and cascades old details", () => {
	const slow = start("slow");
	const active = start("active");
	for (let i=0; i<5; i++) complete(start(String(i)));
	complete(slow);
	assert.equal(readRun("0"),null);
	assert.equal(readDetail("0",1),null);
	assert.equal(readDetail("slow",1)?.variables.id,"slow");
	assert.equal(readRun(active.id)?.id,active.id);
	assert.equal(readRun(undefined,"slow",null)?.resultCount,1);
	assert.equal(database().prepare("SELECT count(*) AS n FROM loop_data.loop_result").get()?.n,5);
});

test("out-of-order rows share immutable inputs and preserve changed variables across key rotation", () => {
	const shared = {list:Array.from({length:1948}, (_,i) => String(i))};
	const run = start("shared", shared);
	for (const iteration of [3,2]) {
		persistRun(run, {
			iteration,startedAt:1,durationMs:10,state:"finished",status:200,assertionStatus:"none",
			variables:shared,postVariables:iteration === 3 ? {list:["changed"]} : shared,
			response:null,error:null,truncated:false
		}, shared);
	}
	assert.deepEqual(readIterationGaps(run.id,2),[{first:1,last:1}]);
	assert.deepEqual(JSON.parse(JSON.stringify(readDetail(run.id,3,true))),{iteration:3,state:"finished",truncated:false});
	assert.equal(readPage(run.id,1,1)[0].iteration,3);
	assert.match(String(readPage(run.id,0,1)[0].variables.list),/1948/);
	setUserKey({key:"secret1",confirmKey:"secret1",idleTimeout:30,idleUnit:"minutes"});
	assert.deepEqual(readDetail(run.id,3)?.variables,shared);
	assert.deepEqual(readDetail(run.id,3)?.postVariables,{list:["changed"]});
	assert.deepEqual(readDetail(run.id,2)?.postVariables,shared);
	resetToDefaultKey({oldKey:"secret1"});
	assert.equal(database().prepare("SELECT count(*) AS n FROM loop_data.loop_input").get()?.n,0);
});

test("vault rotation and reset cover loop metadata, summaries and details", () => {
	complete(start("rotate"));
	setUserKey({key:"secret1",confirmKey:"secret1",idleTimeout:30,idleUnit:"minutes"});
	assert.equal(readRun("rotate")?.state,"finished");
	assert.equal(readPage("rotate",0,1)[0].variables.id,"rotate");
	assert.equal(readDetail("rotate",1)?.variables.id,"rotate");
	resetToDefaultKey({oldKey:"secret1"});
	assert.equal(readRun("rotate"),null);
	assert.equal(readDetail("rotate",1),null);
});

test("failed result insert does not advance the persisted count", () => {
	const run=start("failed");
	database().exec("CREATE TRIGGER loop_data.fail_write BEFORE INSERT ON loop_result BEGIN SELECT RAISE(ABORT,'disk error'); END");
	assert.throws(()=>complete(run),/disk error/);
	assert.equal(readRun(run.id)?.completed,0);
	assert.equal(readDetail(run.id,1),null);
});

test("deep pages match ordered ranks before and after missing iterations arrive", () => {
	const run = start("deep");
	const db = database();
	const insert = db.prepare("INSERT INTO loop_data.loop_result VALUES(?,?,?,?)");
	// Fill the skipped prefix with opaque rows. Only the selected summaries are decrypted.
	const add = (iteration: number) => persistRun(run, {
		iteration, startedAt:1, durationMs:1, state:"finished", status:200, assertionStatus:"none",
		variables:{}, postVariables:{}, response:null, error:null, truncated:false
	});
	for (let i = 1; i < 1000; i++) insert.run(run.id, i, "", "");
	for (const i of [1004, 1001, 1003, 1002]) add(i);
	const page = (total: number) => readPage(run.id, 1000, 3, total).map(row => row.iteration);
	assert.deepEqual(page(1003), [1002, 1003, 1004]);
	assert.deepEqual(readIterationGaps(run.id,1003),[{first:1000,last:1000}]);
	add(1000);
	assert.deepEqual(readIterationGaps(run.id,1004),[]);
	assert.deepEqual(page(1004), [1001, 1002, 1003]);
	assert.deepEqual(readPage(run.id, 1003, 3, 1004).map(row => row.iteration), [1004]);
});
