import assert from "node:assert/strict";
import {test} from "node:test";
import {deletionPlan} from "../core/utils/redisDeleteTask.ts";

test("filters selected prefixes and explicit keys using Redis byte glob semantics", () => {
	for (const selection of [{prefixes:["a:"]}, {keys:["a:x","a:中"].map(key => ({key, selected:true}))}]) {
		const plan = deletionPlan({action:"start", ...selection, filterPattern:"a:?"}, ":");
		assert.equal(plan.matches("a:x"),true);
		assert.equal(plan.matches("a:中"),false);
	}
});

test("prefixes preserve whitespace and literal glob characters without adding a delimiter", () => {
	const raw = " [x]*?\\ ";
	const plan = deletionPlan({action:"start",prefixes:[raw,raw]},":");
	assert.equal(plan.pattern," \\[x\\]\\*\\?\\\\ *");
	assert.ok(plan.matches(raw));
	assert.ok(plan.matches(raw+"item"));
	assert.ok(!plan.matches(raw.trim()+"item"));
	assert.ok(!plan.matches(" xabc "));
	for (const prefixes of [[],[""],["valid",""]]) {
		assert.throws(()=>deletionPlan({action:"start",prefixes},":"));
	}
});

test("prefixes share one scan with folders and exact keys, preserving exclusions and filter", () => {
	const plan = deletionPlan({action:"start",prefixes:["ca","cache"],filterPattern:"item",
		folders:[{path:["other"],selected:true},{path:["cache","private"],selected:false}],
		keys:[{key:"cache:item",selected:false},{key:"outside:item",selected:true}]},":");
	assert.equal(plan.scan,true);
	assert.deepEqual(plan.explicit,[]);
	assert.equal(plan.pattern,"*");
	for (const key of ["cache:item1","case:item","other:item","outside:item"]) assert.ok(plan.matches(key));
	for (const key of ["cache:item","cache:private:item","case:entry","outside:item2"]) assert.ok(!plan.matches(key));
});

test("deletion uses exact key and closest folder, including a custom separator", () => {
	const plan = deletionPlan({action:"start", folders:[
		{path:["a/b"],selected:true}, {path:["a/b","skip"],selected:false},
		{path:["a/b","skip","open"],selected:true}
	], keys:[{key:"a/b::skip::keep",selected:true},{key:"a/b::item",selected:false},
		{key:"outside",selected:true}]}, "::");
	for (const name of ["a/b::yes","a/b::skip::open::item","a/b::skip::keep","outside"]) assert.ok(plan.matches(name));
	for (const name of ["a/b","a/b::skip::other","a/b::item","a::b::x","outside::x"]) assert.ok(!plan.matches(name));
	assert.equal(plan.pattern,"*");
});

test("a filter limits a selected prefix and an empty selection cannot delete the DB", () => {
	const plan = deletionPlan({action:"start",folders:[{path:["cache"],selected:true}],filterPattern:"user"},":");
	assert.equal(plan.pattern,"cache:*");
	assert.ok(plan.matches("cache:users:id"));
	assert.ok(!plan.matches("cache:another"));
	assert.ok(!plan.matches("cache2:users"));
	assert.throws(()=>deletionPlan({action:"start",folders:[{path:[],selected:true}]},":"));
	assert.throws(()=>deletionPlan({action:"start",keys:[{key:"key",selected:false}]},":"));
});
