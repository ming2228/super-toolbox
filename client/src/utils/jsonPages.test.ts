import {test} from "node:test";
import assert from "node:assert/strict";
import {MiB,indexJson} from "./jsonPages.ts";

async function roundTrip(source: string) {
	const blob = new Blob([source]);
	const index = await indexJson(blob,()=>{});
	const pages = await Promise.all(index.ranges.map(async ([a,b]) => {
		assert.ok(b-a<=MiB);
		return new TextDecoder("utf8",{fatal:true,ignoreBOM:true}).decode(await blob.slice(a,b).arrayBuffer());
	}));
	const [a,b] = index.array ? ["[","]"] : index.object ? ["{","}"] : ["",""];
	for (const page of pages) if (a) JSON.parse(a+page+b);
	assert.equal(a+pages.join(a ? "," : "")+b,source);
	return index;
}

test("array pages preserve nested JSON, escapes, Unicode, and integer spelling",async()=>{
	const row = '{"amount":12345678901234567890,"v":[true,false,null,-1.01e-3,"🥝中\\\"\\\\,]{}\\u002c"]}';
	const index = await roundTrip("[\n"+Array(25000).fill(row).join(",\r\n")+"\n]");
	assert.ok(index.array && index.ranges.length > 2);
});

test("object members and UTF-8 raw pages stay intact",async()=>{
	const value = "一二三🍊".repeat(10000);
	const index = await roundTrip(JSON.stringify(Object.fromEntries(Array.from({length:20},(_,i)=>[i,value]))));
	assert.ok(index.object && index.ranges.length > 1);
	const raw = await roundTrip(JSON.stringify([value.repeat(10)]));
	assert.ok(!raw.array && raw.ranges.length > 1);
	assert.equal((await roundTrip("[".repeat(1001)+"0"+"]".repeat(1001))).array,false);
});

test("invalid inputs never reach staging",async()=>{
	for (const text of ["", "[,]", "[1,]", "{,}", "[1 2]", "[}", '{"x"}','{"a":}', '{"x":1,}', '["\\z"]','["\\u123"]',
		'["x\n"]', "null true", "[01]", "[1e]", "NaN", "{}", "[]", "[{}]"]) {
		if (["{}","[]","[{}]"].includes(text)) await roundTrip(text);
		else await assert.rejects(indexJson(new Blob([text]),()=>{}), /JSON 格式错误/,text);
	}
	await assert.rejects(indexJson(new Blob([new Uint8Array([0xff])]),()=>{}));
});
