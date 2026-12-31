import {test} from "node:test";
import assert from "node:assert/strict";
import {lintJs} from "./lintJs.ts";
import type {LintContext} from "./lintTypes.ts";

for (const lang of ["javascript","typescript"] as const) {
	const lint = (code:string, extra:Partial<LintContext>={}) => lintJs({
		lang,code,stage:"transform",root:"item",reserved:["item","index","length"],fields:["price"],...extra
	});
	test(lang + " blocks invalid bodies, redeclarations and writes to injected bindings", () => {
		for (const code of [
			"const a = ;","return (","let a; let a;","break;","let item;","function f(index) {}",
			"items.map(({price: item}) => item)","try {} catch (item) {}","({ item } = obj)",
			"[index] = []","length++","item ??= 1","for (item of []) {}","const {price: index} = item"
		]) assert.ok(lint(code).some(x => x.blocking),code);
	});
	test(lang + " respects scopes, member writes, literal keys and sandbox APIs", () => {
		for (const code of [
			"item.price = 2; item.newField = 1; return item",
			"const {item: cost} = {item: 2}; return {item: cost, index}",
			'return item.hasOwnProperty("price")',
			"const JSON = {pars: () => 1}; return JSON.pars()",
			"return [item].map(row => row.price).join(',').trim()",
			"return JSON.stringify([dayjs(), decimal(1), Decimal.sum(1), BigInt(2), Math.abs(index)])",
			"try { return item.price } catch (e) { console.log(e); return 0 }",
			'return typeof fetch === "undefined"'
		]) assert.deepEqual(lint(code),[],code);
		assert.ok(lint("{let local = 1; console.log(local)} return local").some(x => x.message.includes("未声明")));
	});
	test(lang + " locates unresolved names within try in UTF-16 and does not block", () => {
		const code = '// ✨🧩\ntry {return price} catch {} return 0';
		const issues = lint(code);
		assert.ok(issues.some(x => x.severity === "error" && code.slice(x.from,x.to)==="price" && x.message.includes("item.price")));
		assert.equal(issues.length,1);
		assert.deepEqual(lint("item.copy = null; try { item.copy = JSON.parse(item.price); } catch (error) {} return item"),[]);
		assert.ok(!issues.some(x => x.blocking));
	});
	test(lang + " reports nonblocking mistakes", () => {
		for (const [code,pattern] of [
			["const a = 1; a = 2; return a",/常量/],["return JSON.pars('1')",/JSON.parse/],
			["return item.prcie",/price/],["const unused=1; return item",/未使用/],
			["function nested() { return item } nested()",/return/], ["return item.price = 2",/===/]
		] as const) {
			const issues = lint(code,{stage:"filter"});
			assert.ok(issues.some(x => pattern.test(x.message)),code + JSON.stringify(issues));
			assert.ok(!issues.some(x => x.blocking));
		}
	});
}

test("TS accepts interfaces and reports type mismatches while JS rejects annotations", () => {
	const context:LintContext = {lang:"typescript",stage:"transform",root:"item",reserved:["item"],fields:[],
		code:"interface Row { price: number } const row: Row = item; return row.price"};
	assert.deepEqual(lintJs(context),[]);
	assert.ok(lintJs({...context,code:'const a:number = "x"; return a'}).some(x => !x.blocking && x.severity==="error"));
	assert.ok(lintJs({...context,lang:"javascript"}).some(x => x.blocking));
});

test("injected JSON still reports misspelled methods",()=>{
	const issues=lintJs({lang:"javascript",stage:"transform",root:"item",reserved:["JSON","dayjs"],fields:[],code:"return JSON.pars(unknown)"});
	assert.ok(issues.some(issue=>issue.message.includes("JSON.pars")));
	assert.ok(issues.some(issue=>issue.message.includes("unknown")));
});
