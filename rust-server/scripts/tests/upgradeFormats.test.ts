import assert from "node:assert/strict";
import {test} from "node:test";
import {useMemoryStore} from "./memoryStore.js";
import {openShareInner, sealShareInner} from "../core/utils/dataShareEnvelope.js";
import {mindMapRoutes} from "../core/routes/mindMap.js";
import type {Router} from "../core/router.js";
import {DIAGRAM_FORMAT} from "../../../shared/diagram.js";

useMemoryStore();

test("exports the new share format and accepts both names without bypassing validation", () => {
	const value = {categories:["json"], jsonEdit:[]};
	const envelope = sealShareInner(value, "fixture");
	assert.equal(envelope.format, "super-toolbox-share");
	for (const format of ["node-tools-share", "super-toolbox-share"]) {
		assert.deepEqual(openShareInner({...envelope,format}, "fixture"), value);
		assert.throws(() => openShareInner({...envelope,format}, "invalid"));
	}
	assert.throws(() => openShareInner({...envelope,format:"other"}, "fixture"));
});

test("1.0.0 and new diagram files use the same validated import route", async () => {
	let load!: (req:{body:unknown})=>Promise<{code:number}>;
	const noop = () => {};
	await mindMapRoutes({
		get:noop, delete:noop, put:noop, patch:noop, addHook:noop, setErrorHandler:noop,
		post(path:string,_options:unknown,handler:typeof load){if(path==="/import") load=handler;}
	} as unknown as Router);
	assert.equal(DIAGRAM_FORMAT, "super-toolbox.diagram");
	for (const format of ["node-tools.diagram", DIAGRAM_FORMAT, "other"]) {
		const header={format,version:1,name:"导入"};
		const expected=format==="other"?400:200;
		assert.equal((await load({body:{...header,kind:"mind-map",nodes:[{title:"主题",parentId:null}]}})).code,expected);
		assert.equal((await load({body:{...header,kind:"flowchart",nodes:[{title:"开始",position:{x:0,y:0}}],edges:[]}})).code,expected);
	}
});
