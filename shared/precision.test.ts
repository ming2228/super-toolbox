import {test} from "node:test";
import assert from "node:assert/strict";
import {Decimal, decimal, parseExact, stringifyExact} from "./precision.ts";

test("restricted exponents apply to inputs and final values, not intermediate terms", () => {
	const D = Decimal.clone({minE: -5});
	assert.equal(D.atan2(1, 2).toFixed(10), "0.4636476090");
	for (const limits of [{minE: -5}, {maxE: 5}, {minE: -5, maxE: 5}]) {
		const full = Decimal.clone({precision: 32, rounding: Decimal.ROUND_DOWN});
		const narrow = full.clone({...limits});
		const x = narrow("0.5");
		for (const name of ["atan", "asin", "acos", "sin", "cos", "tan", "sinh", "cosh", "tanh",
			"asinh", "atanh", "exp", "ln", "sqrt", "cbrt"] as const) {
			assert.equal(x[name]().toString(), full("0.5")[name]().toString(), name);
		}
		assert.equal(narrow.atan2(1, -2).toString(), full.atan2(1, -2).toString());
		assert.equal(x.inverseTangent().constructor, x.constructor);
		assert.equal(narrow.atan2(1, 2).constructor, x.constructor);
	}
	assert.throws(() => D.atan2("1e-6", 1), /数字超出 Decimal 范围/);
	assert.throws(() => D.atan2("1e-5", 2), /运算结果超出 Decimal 范围/);
	assert.throws(() => D("1e-5").atan(), /运算结果超出 Decimal 范围/);
});

test("revivers see decimal values as leaves and preserve holder and deletion semantics", () => {
	const keys:string[] = [];
	const value = parseExact('{"a":[0.1234567890123456789,2],"s":3}', function(this:unknown, key, item) {
		keys.push(key);
		if (item instanceof Decimal) {
			assert.ok(Array.isArray(this));
			assert.equal(this[0], item);
			return item.plus(1);
		}
		if (key === "1") return undefined;
		return key === "s" ? -1 : item;
	}) as {a:unknown[]};
	assert.deepEqual(keys, ["0","1","a","s",""]);
	assert.equal(1 in value.a, false);
	assert.equal(stringifyExact(value), '{"a":[1.1234567890123456789,null],"s":-1}');
});

test("script numbers preserve exact input and ordinary JS arithmetic", () => {
	const raw = '[9007199254740991,9007199254740993,-9007199254740993,0.1,0.12345678901234567890123456789,1e400,1e-400]';
	const values = parseExact(raw) as unknown[];
	assert.deepEqual(values.map(v => typeof v), ["number","bigint","bigint","number","object","object","object"]);
	assert.equal(stringifyExact(values), raw);
	assert.deepEqual(parseExact("[1.00,1e-2,0.0]"), [1,0.01,0]);
	assert.equal(decimal(9007199254740993n).plus(2).toFixed(), "9007199254740995");
	assert.equal(stringifyExact({value: decimal(0.1).plus(0.2), id: 9007199254740993n + 1n}),
		'{"value":0.3,"id":9007199254740994}');
	assert.equal(stringifyExact(new Decimal("123456789012345678901234567890.123456789").minus("0.000000001")),
		"1.23456789012345678901234567890123456788e+29");
});

test("rejects already rounded integers and non-finite computations", () => {
	for (const v of [NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => stringifyExact({v}), /安全范围/);
		assert.throws(() => decimal(v), /安全范围/);
	}
	assert.throws(() => stringifyExact(decimal(1).div(0)), /有限数字/);
	assert.throws(() => parseExact("1e-999999999999999999"), /范围/);
});

test("JSON options and string escaping survive the precision layer", () => {
	const data = parseExact('{"a":1,"b":"n","a":2}', (key, v) => key === "a" ? 12345678901234567890n : v);
	assert.equal(stringifyExact(data, ["a"], 2), '{\n  "a": 12345678901234567890\n}');
	assert.equal(stringifyExact({x:"\"\n",y:undefined,z:[null]}), JSON.stringify({x:"\"\n",z:[null]}));
	assert.equal(JSON.stringify({x:decimal(1)}), '{"x":"1"}');
});

test("direct decimal input rejects nonzero underflow but accepts exact zero", () => {
	assert.throws(() => decimal("1e-999999999999999999"), /范围/);
	assert.equal(decimal("-0.00e-999999999999999999").isZero(), true);
});

test("toJSON receives the key and runs once before replacers with the original holder", () => {
	const obj = {date:new Date(0), nested:[{toJSON(key:string) { return key; }}]};
	const mask = function(this:unknown, key:string, v:unknown) {
		if (key === "date") assert.equal(this, obj);
		return typeof v === "string" && key === "date" ? "redacted" : v;
	};
	assert.equal(stringifyExact(obj, mask), JSON.stringify(obj, mask));
	assert.equal(stringifyExact(obj, ["nested"]), JSON.stringify(obj, ["nested"]));
	assert.equal(stringifyExact({a:1}, (k,v) => k === "a" ? {toJSON(){return 2;}} : v), '{"a":{}}');
	assert.equal(stringifyExact([decimal("1.1"),9007199254740993n], (_k,v) => v), "[1.1,9007199254740993]");
});

test("Decimal arithmetic distinguishes underflow from exact zero", () => {
	const min = decimal("1e-9000000000000000");
	for (const operation of [
		() => min.div(10), () => min.dividedBy(10), () => min.mul("0.1"), () => min.times(min),
		() => Decimal.mul(min, min), () => Decimal.div(min, 10),
		() => decimal("1.1e-9000000000000000").minus(min),
		() => min.plus("-1.1e-9000000000000000")
	]) assert.throws(operation, /超出 Decimal 范围/);
	assert.equal(stringifyExact([min.sub(min), min.add(min.neg()), min.mul(0), decimal(0).div(min)]), "[0,0,0,0]");
});

test("instances expose the checked constructor of their own clone after calculations", () => {
	for (const D of [Decimal, Decimal.clone({minE: -3, precision: 6}).clone()]) {
		const tiny = "1e" + (D.minE - 1);
		for (const result of [D(1), D(1).plus(2), D(1).neg(), D(2).sqrt(), D.sum(1, 2),
			D.hypot(3, 4), D.atan2(1, 2), ...D("0.25").toFraction()]) {
			const C = result.constructor as typeof Decimal;
			assert.equal(C, D);
			assert.throws(() => new C(Number.MAX_SAFE_INTEGER + 1), /安全范围/);
			assert.throws(() => C(tiny), /Decimal 范围/);
			assert.equal(C(1).div(3).precision(), D.precision);
		}
	}
});

test("direct and static Decimal inputs are checked before conversion, including in clones", () => {
	for (const D of [Decimal, Decimal.clone().clone()]) {
		const tiny = "1e-9000000000000001";
		for (const op of [
			() => new D(tiny), () => D(tiny), () => D.min(1, tiny), () => D.max(tiny, 1),
			() => D.sum(1, tiny), () => D.div(tiny, 1), () => D.div(1, tiny),
			() => D.hypot(1, tiny), () => D.pow(1, tiny), () => new D(1).plus(tiny)
		]) assert.throws(op, /Decimal 范围/);
		const unsafe = Number.MAX_SAFE_INTEGER + 1;
		for (const op of [() => new D(unsafe), () => D.sum(0, unsafe), () => new D(1).plus(unsafe),
			() => new D(1).sub(unsafe), () => new D(1).times(unsafe), () => new D(1).div(unsafe)]) {
			assert.throws(op, /安全范围/);
		}
		assert.equal(stringifyExact([new D("0e-9000000000000001"), D.sum(1, "9007199254740993")]), "[0,9007199254740994]");
	}
});

test("clones use their own settings without changing the host or trusting object tags", async () => {
	const {default: Host} = await import("decimal.js");
	const D = Decimal.clone({precision: 4, minE: -3});
	assert.equal(stringifyExact([new D(1).div(3), D.clone().div(1, 3)]), "[0.3333,0.3333]");
	assert.throws(() => new D(1).plus("1e-4"), /范围/);
	assert.throws(() => new D("1e-3").div(10), /范围/);
	assert.equal(Decimal.precision, 80);
	assert.equal(new Host(1).plus(Number.MAX_SAFE_INTEGER + 1).toString(), "9007199254740993");
	const fake = {toStringTag: "[object Decimal]", toString: () => "123"};
	assert.equal(stringifyExact(fake), '{"toStringTag":"[object Decimal]"}');
});

test("Decimal comparison aliases and other value arguments reject rounded Numbers", () => {
	const unsafe = Number.MAX_SAFE_INTEGER + 1;
	for (const D of [Decimal, Decimal.clone()]) {
		const value = D("9007199254740992");
		for (const name of ["eq", "equals", "cmp", "comparedTo", "lt", "lessThan", "lte",
			"lessThanOrEqualTo", "gt", "greaterThan", "gte", "greaterThanOrEqualTo",
			"divToInt", "dividedToIntegerBy", "mod", "modulo", "pow", "toPower",
			"log", "logarithm", "toNearest", "toFraction"] as const) {
			assert.throws(() => value[name](unsafe), /安全范围/, name);
			assert.throws(() => value[name]("1e-9000000000000001"), /Decimal 范围/, name);
		}
		assert.throws(() => value.clamp(0, unsafe), /安全范围/);
		assert.throws(() => value.clampedTo(unsafe, 1), /安全范围/);
		assert.throws(() => D.atan2(1, unsafe), /安全范围/);
		assert.equal(value.eq("9007199254740993"), false);
		assert.equal(value.cmp(9007199254740993n), -1);
	}
});

test("Decimal checks final results without rejecting exact zeros or intermediate small values", () => {
	const D = Decimal.clone({minE: -3});
	for (const op of [
		() => D.sum("0.0011", "-0.001"), () => D.pow("0.001", 2), () => D(10).pow(-4),
		() => D("0.01").toPower(2), () => D.mod("0.0011", "0.001"),
		() => D.exp(-12), () => D.ln("1.0001"), () => D.atan2("0.001", 10)
	]) assert.throws(op, /运算结果超出 Decimal 范围/);
	assert.equal(stringifyExact([
		D.sum("0.0011", "-0.001", "0.001", "-0.0011"), D.pow(0, 2), D.mod(4, 2),
		D(1).divToInt(2), D("0.001").toNearest(1), D.log(1), D.sin(0), D.atan2(0, 1)
	]), "[0,0,0,0,0,0,0,0]");
	assert.equal(D.sum("0.0011", "-0.001", 1).toString(), "1.0001");
	assert.equal(D.hypot("0.003", "0.004").toString(), "0.005");
	assert.equal(D(2).sqrt().toFixed(5), "1.41421");
});
