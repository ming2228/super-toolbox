import {test} from "node:test";
import assert from "node:assert/strict";
import {formatScript} from "./formatScript.ts";

for (const [language,source,expected] of [
	["javascript","return {x:1}","return { x: 1 };"],
	["typescript","const x:number=1;return x","const x: number = 1;\nreturn x;"],
	["php",'// x=2\nreturn ["x"=>$x+1];','// x=2\nreturn ["x" => $x + 1];'],
	["lua","if x==2 then\nreturn {a=-2,b=x+1}\nend","if x == 2 then\n  return {a = -2, b = x + 1}\nend"],
	["python",'if x==2:\n return {"a":1,"b":-2}\nreturn f"{x=}"','if x == 2:\n    return {"a": 1, "b": -2}\nreturn f"{x=}"'],
	["ruby",'if x==2\nreturn {a:1,"中"=>x+1}\nend','if x == 2\n  return {a: 1, "中" => x + 1}\nend'],
] as const) {
	test(language + " formats script bodies idempotently", async () => {
		assert.equal(await formatScript(language,source),expected);
		assert.equal(await formatScript(language,expected),expected);
		assert.equal(await formatScript(language,""),"");
		await assert.rejects(formatScript(language,"return ("));
	});
}

test("comments and multiline literals retain their contents", async () => {
	for (const [lang,literal] of [
		["python",'"""a,  b\n  x=2""" # a=1'],
		["ruby",'"a,#{v},z\n   x=2" # a=1'],
		["lua","[=[a,b\n   x=2]=] -- a=1"],
	] as const) assert.equal(await formatScript(lang,"x="+literal),"x = "+literal);
});

test("formatting an expression does not terminate its containing statement",async()=>{
	const {formatRange}=await import("./formatScript.ts");
	assert.equal(await formatRange("javascript","return item.price+1 > 0",7,19),"item.price + 1");
	await assert.rejects(formatRange("javascript",'return "a+1"',8,11));
});

test("Lua attributes and nested Python selections",async()=>{
	const {formatRange}=await import("./formatScript.ts");
	assert.equal(await formatScript("lua","local x <const> = 1\nreturn x+1"),"local x <const> = 1\nreturn x + 1");
	const source="if True:\n    x=1\n    return x";
	assert.equal(await formatRange("python",source,9,source.length),"    x = 1\n    return x");
});

test("multiple selections are validated as one edit",async()=>{
	const {formatRanges}=await import("./formatScript.ts");
	const code="let a=1+2;\nlet b=3+4;";
	assert.deepEqual(await formatRanges("javascript",code,[{from:6,to:9},{from:17,to:20}]),
		[{from:6,to:9,insert:"1 + 2"},{from:17,to:20,insert:"3 + 4"}]);
});
