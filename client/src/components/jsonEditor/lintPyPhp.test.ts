import assert from "node:assert/strict";
import test from "node:test";
import {lintPyPhp} from "./lintPyPhp.ts";

function lint(lang:"python"|"php", code:string, stage:"filter"|"transform"="transform") {
	return lintPyPhp({lang,code,stage,root:"item",reserved:["item","index","length"],fields:["name","price"]});
}

test("Python rejects overwrites including nested targets, aliases, and parameters", () => {
	for (const code of [
		"item = 1","a = item = 2","x, [item, y] = seq","index += 1","(item := 1)",
		"def fn(item): return item","return lambda item: item","for item in seq: pass",
		"return [x for x,item in seq]","try: pass\nexcept Exception as item: pass",
		"with reader as item: pass","import os as item","def fn(a,a): return a"
	]) assert.ok(lint("python",code).some(i => i.blocking && /声明/.test(i.message)),code);
});

test("PHP protects parameters and functions separately, including by-reference loops", () => {
	for (const code of [
		"$item = 1;","[$x, [$item]] = $row;","list($index,$y) = $a;","$item++;","--$length;",
		"function f(&$item) {}","$x = fn($item) => $item;","foreach ($xs as $item => $v) {}",
		"foreach ($xs as &$item) {}","try {} catch (Throwable $item) {}",
		"function DECIMAL() {}","function f($a,$a) {}"
	]) assert.ok(lint("php",code).some(i => i.blocking && /声明/.test(i.message)),code);
	assert.deepEqual(lint("php","$decimal = decimal('1'); return $decimal;"),[]);
});

test("valid scripts allow member writes, imports, nested scopes, library calls and comments", () => {
	for (const code of [
		"item['extra'] = 1\nreturn item.get('price')",
		"import math as m\nreturn m.sqrt(item['price'])",
		"return json.loads('[]', parse_float=Decimal)",
		"return json.loads('[0.5]', parse_float=_decimal)",
		"# item = 1\nreturn [x for x in item if x]",
		"try: return item\nexcept ValueError as e: return str(e)",
		"def f(x): return x\nreturn f(item)"
	]) assert.deepEqual(lint("python",code),[],code);
	for (const code of [
		"$item['extra'] = 1; return $item;",
		"foreach ($item as &$v) { $v++; } return $item;",
		"$x = 1; $x += $index; return $x;",
		"try {return $item;} catch (Throwable $e) {return $e->getMessage();}",
		"return array_map(fn($x) => $x + $index, $item);",
		"/* $item = 1; */ return '$item = 1;';"
	]) assert.deepEqual(lint("php",code),[],code);
});

test("syntax is blocking and unknown names in handlers remain nonblocking with UTF-16 ranges", () => {
	for (const [lang,invalid,code,token] of [
		["python","return (","try: return '😀'\nexcept Exception: return missing","missing"],
		["php","return $item","try {return '😀';} catch (Throwable $e) {return $missing;}","$missing"]
	] as const) {
		assert.ok(lint(lang,invalid).some(i => i.blocking && i.severity === "error"));
		const [issue] = lint(lang,code);
		assert.equal(issue.severity,"error");
		assert.ok(!issue.blocking);
		assert.equal(code.slice(issue.from,issue.to),token);
	}
});

test("field suggestions, unused locals and missing returns stay advisory", () => {
	for (const [lang,code] of [
		["python","try: x = item.get('prcie')\nexcept Exception: pass\ndef f(): return item"],
		["php","try {$x = $item['prcie'];} catch (Throwable $e) {} function f(){return 1;}"]
	] as const) {
		const issues = lint(lang,code);
		assert.ok(issues.every(i => !i.blocking));
		for (const part of ["price","未使用","return"]) assert.ok(issues.some(i => i.message.includes(part)),part);
	}
	assert.ok(lint("php","return $item['price'] = 1;","filter").some(i => !i.blocking && i.message.includes("比较")));
	assert.ok(lint("python","return (ok := True)","filter").some(i => !i.blocking && i.message.includes("比较")));
});

test("updates read locals, and alternate PHP function definitions do not collide", () => {
	assert.deepEqual(lint("python","x = 1\nx += index\nreturn x"),[]);
	assert.deepEqual(lint("python","item['extra']: int = 1\nreturn item"),[]);
	assert.deepEqual(lint("php","if ($item) {function f(){return 1;}} else {function f(){return 0;}} return f();"),[]);
	assert.ok(lint("php","function f(){} function F(){}").some(i => i.blocking));
	assert.ok(lint("python","x += 1\nreturn item").some(i => i.message.includes("未声明")));
	assert.ok(lint("python","import").some(i => i.blocking));
});

test("empty exception handlers are allowed", () => {
	assert.deepEqual(lint("python","try: return item\nexcept Exception: pass\nreturn None"),[]);
	assert.deepEqual(lint("php","try {return $item;} catch (Throwable $e) {} return null;"),[]);
});
