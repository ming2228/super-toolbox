import assert from "node:assert/strict";
import {test} from "node:test";
import {useMemoryStore} from "./memoryStore.js";
import {createRun, persistRun, readDetail, readPage, readRun} from "../core/utils/httpClientLoopResults.js";
import {setUserKey, resetToDefaultKey} from "../core/utils/vaultService.js";
import type {LoopRunSnapshot, LoopResult} from "../../../shared/httpClientLoop.js";

const database = useMemoryStore();

function start(id: string): LoopRunSnapshot {
	const snapshot: LoopRunSnapshot = {
		id,requestId:id,caseId:null,state:"running",stopReason:null,startedAt:1,finishedAt:null,
		completed:0,succeeded:0,failed:0,total:1,error:null,rows:[],resultCount:0
	};
	createRun(snapshot);
	return snapshot;
}

function complete(run: LoopRunSnapshot) {
	const result: LoopResult = {
		iteration:1,startedAt:1,durationMs:10,state:"finished",status:200,assertionStatus:"none",
		variables:{id:run.id},postVariables:{},response:null,error:null,truncated:false
	};
	persistRun({...run,state:"finished",completed:1,resultCount:1,succeeded:1,finishedAt:11,stopReason:"count"}, result);
}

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
