import assert from "node:assert/strict";
import {it} from "node:test";
import {accountChangeWarning, guardDraft} from "./draftGuard.ts";

it("guards account changes before navigation while any editor still has a draft", t => {
	const page = new EventTarget();
	Object.assign(globalThis, {window: page});
	t.after(() => Reflect.deleteProperty(globalThis, "window"));
	let dirty = false;
	const closeDiagram = guardDraft(() => dirty);
	const closeConsole = guardDraft(() => true);
	assert.match(accountChangeWarning(), /未保存/);
	closeConsole();
	assert.equal(accountChangeWarning(), "");
	dirty = true;
	assert.match(accountChangeWarning(), /未保存/);
	const unload = new Event("beforeunload", {cancelable: true});
	Object.defineProperty(unload, "returnValue", {writable: true, value: ""});
	assert.equal(page.dispatchEvent(unload), false);
	closeDiagram();
	assert.equal(accountChangeWarning(), "");
	assert.equal(page.dispatchEvent(new Event("beforeunload", {cancelable: true})), true);
});

it("a temporary document blocks session changes before navigation, even when clean",t=>{
	const page=new EventTarget();
	Object.assign(globalThis,{window:page});
	t.after(()=>Reflect.deleteProperty(globalThis,"window"));
	const release=guardDraft(()=>true,"请先上传或移除临时文档");
	assert.equal(accountChangeWarning(),"请先上传或移除临时文档");
	release();
	assert.equal(accountChangeWarning(),"");
});
