import assert from "node:assert/strict";
import {test} from "node:test";
import request from "./defaultInstance.ts";
import {contentPatch, saveContent} from "./mindMap.ts";

const root = {id:"r", label:"中心", parentId:null};
const first = {id:"a", label:"一", parentId:"r"};
const last = {id:"b", label:"二", parentId:"r"};
const file = {id:"file", revision:2, updatedAt:1, name:"文档", kind:"mind-map" as const, topics:[root,first,last]};

test("旧服务接收完整内容，只有确认服务能力后才发送增量", async t => {
	const changed = {...first, label:"更新"};
	const draft = {...file, topics:[root,changed,last]};
	const reply = {...draft, revision:3, updatedAt:2};
	const put = t.mock.method(request,"put", async () => ({success:true,result:reply}));
	assert.deepEqual(await saveContent(file,draft,false), {saved:reply, incremental:false});
	assert.deepEqual(put.mock.calls[0].arguments, ["/mindMap/documents/file?ack=1", {revision:2, topics:draft.topics}]);
	const {topics,...meta} = reply;
	put.mock.mockImplementation(async () => ({success:true,result:{...meta,splice:true}}));
	assert.deepEqual(await saveContent(file,draft,true), {saved:reply, incremental:true});
	assert.deepEqual(put.mock.calls[1].arguments[1], {revision:2,splice:{topics:{start:1,remove:1,insert:[changed]}}});
	put.mock.mockImplementation(async () => ({success:false,code:409,message:"版本冲突"}));
	await assert.rejects(saveContent(file,draft,true), /版本冲突/);
	assert.equal(put.mock.callCount(),3);
});

test("节点插入、删除和连线增量保持原顺序", () => {
	const added = {...last,id:"c"};
	assert.deepEqual(contentPatch(file,{...file,topics:[root,added,first,last]},true),
		{revision:2,splice:{topics:{start:1,remove:0,insert:[added]}}});
	assert.deepEqual(contentPatch(file,{...file,topics:[root,last]},true),
		{revision:2,splice:{topics:{start:1,remove:1,insert:[]}}});
	const nodes = [first,last].map(({id,label}) => ({id,label,position:{x:0,y:0}}));
	const graph = {...file,kind:"flowchart" as const,flow:{nodes,edges:[]}};
	const edge = {id:"1",source:"a",target:"b",sourceHandle:"right" as const,targetHandle:"left" as const};
	assert.deepEqual(contentPatch(graph,{...graph,flow:{nodes,edges:[edge]}},true),
		{revision:2,splice:{edges:{start:0,remove:0,insert:[edge]},nodes:undefined}});
});
