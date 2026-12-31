import {test} from "node:test";
import assert from "node:assert/strict";
import {renameBinding,scriptBindings} from "./scriptBindings.ts";
import type {Language} from "./scriptEngine.ts";

async function rename(lang:Language,code:string,pos:number,name:string) {
	const changes = await renameBinding(lang,code,pos,name,["item"]);
	for (const change of changes.reverse())
		code = code.slice(0,change.from)+change.insert+code.slice(change.to);
	return code;
}

const cases = [
	["javascript",'/*😀*/ const x=1; [1].map(x=>x); return {x, k:item.x, s:"x"}',
		'/*😀*/ const cost=1; [1].map(x=>x); return {x: cost, k:item.x, s:"x"}'],
	["typescript",'/*😀*/ const x:number=1; function f(x:number){return x} return x',
		'/*😀*/ const cost:number=1; function f(x:number){return x} return cost'],
	["lua",'--😀\nlocal x=1; do local x=x+1;print(x) end; return {x=x, y=item.x}',
		'--😀\nlocal cost=1; do local x=cost+1;print(x) end; return {x=cost, y=item.x}'],
	["ruby",'#😀\nx=1; [1].map {|x| x+1}; return [item.x,"#{x}",x]',
		'#😀\ncost=1; [1].map {|x| x+1}; return [item.x,"#{cost}",cost]'],
	["php",'/*😀*/ $x=1; $f=function() use (&$x){ return "$x"; }; $g=fn($x)=>$x; return $x;',
		'/*😀*/ $cost=1; $f=function() use (&$cost){ return "$cost"; }; $g=fn($x)=>$x; return $cost;'],
	["python",'#😀\nx=1\na=[x for x in x]\ndef f(x=x):\n return x\nreturn item.x + x',
		'#😀\ncost=1\na=[x for x in cost]\ndef f(x=cost):\n return x\nreturn item.x + cost']
] as const;

for (const [lang,code,expected] of cases) {
	test(lang+" resolves shadowing and renames only lexical references at UTF-16 offsets",async () => {
		const id = lang === "php" ? "$x" : "x";
		const matches = (await scriptBindings(lang,code)).filter(b => b.name === id);
		assert.ok(matches.length >= 2);
		assert.equal(matches[0].definition,code.indexOf(id));
		for (const b of matches) for (const r of b.ranges) assert.equal(code.slice(r.from,r.to),id);
		assert.equal(await rename(lang,code,matches[0].ranges.at(-1)!.from,"cost"),expected);
		for (const name of ["item","two words","1invalid",lang === "php" ? "$this" : "if"])
			await assert.rejects(rename(lang,code,code.indexOf(id),name));
	});
}

test("renaming JavaScript destructured shorthand preserves keys and defaults",async () => {
	assert.equal(await rename("javascript","const {x=2}=item; return {x}",7,"price"),
		"const {x: price=2}=item; return {x: price}");
});

test("conflicts, newly captured reads and ambiguous references fail without partial edits",async () => {
	await assert.rejects(rename("typescript","let x=1; let cost=2; return x",4,"cost"));
	await assert.rejects(rename("javascript","let x=1; return cost+x",4,"cost"));
	await assert.rejects(rename("python","x=1\nreturn y + x",0,"y"));
	await assert.rejects(rename("ruby","x=1; {x:}",0,"y"));
	await assert.rejects(rename("php","$x=1; return $x;",0,"$item"));
	await assert.rejects(rename("lua","return item.x",12,"y"));
});

test("PHP class properties and static members are not local variables",async () => {
	assert.equal(await rename("php","$x=1; class C { public static $x; } return C::$x + $x;",0,"$cost"),
		"$cost=1; class C { public static $x; } return C::$x + $cost;");
});

test("Python nonlocal declarations and writes resolve to the enclosing function",async () => {
	const code = "x=1\ndef inc():\n nonlocal x\n x+=1\nreturn x";
	assert.equal(await rename("python",code,0,"cost"),code.replaceAll("x","cost"));
});

test("Python class attributes are protected and methods skip the class namespace",async () => {
	const code = "x=1\nclass Foo:\n x=2\n def get(self):\n  return x\nreturn Foo.x";
	const matches = (await scriptBindings("python",code)).filter(b => b.name === "x");
	assert.deepEqual(matches.map(b => b.ranges.map(r => r.from)),[[0,code.indexOf("x\nreturn")],[code.indexOf("x=2")]]);
	await assert.rejects(rename("python",code,code.indexOf("x=2"),"cost"));
});

test("PHP parameters used in named arguments cannot be partially renamed",async () => {
	const code = "function f($v){ return $v; } return f(v:1);";
	await assert.rejects(rename("php",code,code.indexOf("$v"),"cost"));
});
