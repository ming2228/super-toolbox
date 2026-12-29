import {test} from "node:test";
import assert from "node:assert/strict";
import {upgradeStorage} from "./upgradeStorage.ts";

function fixture() {
	const items = new Map([
		["node-tools:service", "legacy"], ["super-toolbox:service", "current"],
		["node-tools:service:abc:user:root:node-tools:mind-map:active", "node-tools:literal"],
		["node-tools:account-session:web:test", "opaque"],
		["other", "unchanged"]
	]);
	return {
		get length(){return items.size;},
		key:(i:number)=>Array.from(items.keys())[i]??null,
		getItem:(key:string)=>items.get(key)??null,
		setItem:(key:string,value:string)=>{items.set(key,value);},
		removeItem:(key:string)=>{items.delete(key);}, clear:()=>items.clear()
	};
}

test("1.0.0 storage migration preserves scope, newer values and logout",()=>{
	const store = fixture();
	upgradeStorage(store);
	assert.equal(store.getItem("super-toolbox:service"),"current");
	assert.equal(store.getItem("super-toolbox:service:abc:user:root:super-toolbox:mind-map:active"),"node-tools:literal");
	const session="super-toolbox:account-session:web:test";
	assert.equal(store.getItem(session),"opaque");
	assert.equal(store.getItem("node-tools:account-session:web:test"),null);
	store.removeItem(session);
	upgradeStorage(store);
	assert.equal(store.getItem(session),null);
	assert.equal(store.getItem("other"),"unchanged");
});

test("a quota error keeps the original session recoverable",()=>{
	const store=fixture();
	const write=store.setItem;
	store.setItem=()=>{throw Error("quota");};
	assert.throws(()=>upgradeStorage(store), /quota/);
	assert.equal(store.getItem("node-tools:account-session:web:test"),"opaque");
	store.setItem=write;
	upgradeStorage(store);
	assert.equal(store.getItem("super-toolbox:account-session:web:test"),"opaque");
});
