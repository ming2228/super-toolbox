import assert from "node:assert/strict";
import test from "node:test";
import {lintLuaRuby} from "./lintLuaRuby.ts";

function lint(lang:"lua"|"ruby",code:string,stage:"transform"|"filter"="transform") {
	return lintLuaRuby({lang,code,stage,root:"item",reserved:["item","index","length"],fields:["name"]});
}

for (const lang of ["lua","ruby"] as const) {
	test(lang+" blocks syntax errors and reserved bindings",async () => {
		const syntax = await lint(lang,"return (");
		assert.ok(syntax.some(issue => issue.blocking && issue.message.includes("语法")));
		const snippets = lang === "lua"
			? ["local item = 1","item, x = 1, 2","local function f(index) end","for length=1,3 do end",
				"for _,item in pairs({}) do end","function item() end"]
			: ["item ||= 1","item, x = 1, 2","def f(index); end","for length in [1]; end",
				"[1].each { |item| item }","begin; raise; rescue => item; end","->(index:) { index }"];
		for (const code of snippets) {
			const issue = (await lint(lang,code)).find(item => item.blocking);
			assert.ok(issue?.message.includes("预置变量"),code);
			assert.match(code.slice(issue.from,issue.to),/^(item|index|length)$/);
		}
	});
	test(lang+" reports nonblocking diagnostics at UTF-16 offsets",async () => {
		const code = (lang === "lua" ? "local " : "") + 'x = "中🎨"; return item["nme"] + missing';
		const issues = await lint(lang,code);
		assert.ok(issues.every(issue => !issue.blocking));
		const token = (severity:string) => {
			const issue = issues.find(i => i.severity === severity)!;
			return code.slice(issue.from,issue.to);
		};
		assert.equal(token("error"),"missing");
		assert.equal(token("warning"),"nme");
		assert.equal(token("info"),"x");
		assert.ok(issues.some(issue => issue.message.includes("name")));
	});
	test(lang+" permits field writes and warns in filters",async () => {
		const code = 'item["copy"] = item["name"]';
		assert.deepEqual(await lint(lang,code+"; return item"),[]);
		assert.ok((await lint(lang,code,"filter")).some(issue => !issue.blocking && issue.message.includes("==")));
	});
}

test("Lua respects local scopes, nested returns, literal keys and comments",async () => {
	assert.deepEqual(await lint("lua",'-- item = 0\nlocal x = item.name; return {item=x, index="length = 0"}'),[]);
	const issues = await lint("lua","local function f(a) return a end; do local b = 3 end; print(f(b))");
	assert.ok(issues.some(issue => issue.message.includes("return")));
	assert.ok(issues.some(issue => issue.message.includes("未声明") && issue.message.includes("b")));
});

test("Ruby permits implicit returns and checks names inside rescue",async () => {
	assert.deepEqual(await lint("ruby",'item["name"].to_s.strip # item = 0'),[]);
	assert.deepEqual(await lint("ruby",'begin; raise; rescue => e; e.message; end'),[]);
	const issues = await lint("ruby","begin; missing; rescue; end");
	assert.ok(issues.some(issue => !issue.blocking && issue.message.includes("未声明")));
	assert.equal(issues.length,1);
	assert.deepEqual(await lint("ruby","begin; raise; rescue; end; return item"),[]);
});

test("Ruby constants are readable and rebinding them is blocked",async () => {
	const context = {lang:"ruby",stage:"transform",root:"item",fields:[],reserved:["item","JSON","BigDecimal"]} as const;
	const check = (code:string) => lintLuaRuby({...context,code,reserved:[...context.reserved],fields:[]});
	assert.deepEqual(await check('JSON.generate(BigDecimal("1"))'),[]);
	for (const code of ["JSON = 1","BigDecimal ||= 0","::JSON = nil"])
		assert.ok((await check(code)).some(issue => issue.blocking));
});

test("Lua 5.4 attributes keep offsets and colon methods bind self",async () => {
	const code = "local t <const> = {}; function t:f() return self end; return t:f()";
	assert.deepEqual(await lint("lua",code),[]);
	const bad = "local x <const>, item <close> = 1, nil; return x";
	const issue = (await lint("lua",bad)).find(i => i.blocking)!;
	assert.equal(bad.slice(issue.from,issue.to),"item");
});
