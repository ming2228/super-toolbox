import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {useMemoryStore} from "./memoryStore.js";
import * as loopValues from "../../../shared/httpClientLoopValues.js";
import {
	markJsonVariables, hasJsonVariables, readVariable, interpolateJsonTemplate,
	formatJsonTemplate, listArrayPaths, listLoopVariableHints
} from "../../../shared/httpClientLoopValues.js";
import {interpolateTemplates} from "../core/utils/httpClientVars.js";
import {applyMockJs} from "../core/utils/httpClientMockJs.js";
import * as store from "../core/utils/httpClientStore.js";

useMemoryStore();

function context() {
	const vars = {
		data: JSON.stringify({users: [{items: [{name: "Alice", id: 7}], enabled: true}]}),
		ids: "[10,20]", i: "0", j: "0", indexes: "[1]", note: 'a"b\n@integer(1,1)', numericText: "12"
	};
	markJsonVariables(vars, ["data", "ids", "i", "j", "indexes"]);
	return vars;
}

function badRequest(fn: () => unknown, pattern: RegExp) {
	assert.throws(fn, (error: Error & {statusCode?: number}) => error.statusCode === 400 && pattern.test(error.message));
}

describe("loop variable values", () => {
	it("reuses large immutable input only while its type and value still match", () => {
		const original = {ids:JSON.stringify(Array.from({length:1948}, (_,i)=>String(i)))};
		markJsonVariables(original, ["ids"]);
		const shared = loopValues.cacheLoopInputs(original, ["ids"]);
		const fork = {...original};
		loopValues.copyVariableTypes(original, fork);
		assert.equal(readVariable("ids", fork), shared.ids);
		loopValues.writeVariable(fork, "ids", ["changed"]);
		assert.equal(readVariable("ids[0]", fork), "changed");
		loopValues.writeVariable(fork, "ids", original.ids);
		assert.equal(readVariable("ids", fork), original.ids);
		assert.equal(readVariable("ids.length", original), 1948);
	});

	it("clears a JSON key's old type when replacing its object with text", () => {
		const vars = {value: '{"old":true}', other: "[1,2]"};
		markJsonVariables(vars, ["value", "other"]);
		loopValues.writeVariable(vars, "value", "after");
		assert.equal(vars.value, "after");
		assert.equal(readVariable("value", vars), "after");
		assert.deepEqual(readVariable("other", vars), [1, 2]);
		assert.equal(hasJsonVariables(vars), true);
		loopValues.writeVariable(vars, "other", "[]");
		assert.equal(readVariable("other", vars), "[]");
		assert.equal(hasJsonVariables(vars), true);
	});

	it("writes native structured and primitive values with their current JSON type", () => {
		const vars: Record<string, string> = {value: "before"};
		loopValues.writeVariable(vars, "value", {users: [{name: "Alice"}]});
		assert.equal(vars.value, '{"users":[{"name":"Alice"}]}');
		assert.equal(readVariable("value.users[0].name", vars), "Alice");
		for (const value of [[1, 2], 3, false, null]) {
			loopValues.writeVariable(vars, "value", value);
			assert.deepEqual(readVariable("value", vars), value);
		}
		assert.equal(hasJsonVariables(vars), true);
	});

	it("copies whole JSON values and stores JSON string values as their original text", () => {
		const vars: Record<string, string> = {source: '{"nested":[1]}', string: JSON.stringify('a"b\n@integer(1,1)')};
		markJsonVariables(vars, ["source", "string"]);
		loopValues.writeVariable(vars, "copy", readVariable("source", vars));
		assert.deepEqual(readVariable("copy", vars), {nested: [1]});
		loopValues.writeVariable(vars, "string", readVariable("string", vars));
		assert.equal(vars.string, 'a"b\n@integer(1,1)');
		assert.equal(readVariable("string", vars), 'a"b\n@integer(1,1)');
		assert.deepEqual(readVariable("source", vars), {nested: [1]});
	});

	it("keeps text distinct from JSON and metadata outside the variable map", () => {
		const vars = context();
		assert.equal(readVariable("numericText", vars), "12");
		assert.deepEqual(readVariable("ids", vars), [10, 20]);
		assert.equal(readVariable("i", vars), 0);
		assert.equal(hasJsonVariables(vars), true);
		assert.equal(Object.getOwnPropertySymbols(vars).length, 0);
		assert.equal(hasJsonVariables({...vars}), false);
		const empty = {};
		markJsonVariables(empty, []);
		assert.equal(hasJsonVariables(empty), true);
		vars.data = '{"users":[]}';
		assert.deepEqual(readVariable("data.users", vars), []);
		markJsonVariables(vars, ["numericText"]);
		assert.deepEqual(readVariable("ids", vars), [10, 20]);
		assert.equal(readVariable("numericText", vars), 12);
	});

	it("renders marked JSON strings and primitives correctly in text positions", () => {
		const vars = {name: JSON.stringify('a"b\n'), enabled: "true", empty: "null", numeric: "9"};
		markJsonVariables(vars, Object.keys(vars));
		assert.equal(interpolateTemplates("{{name}}/{{enabled}}/{{empty}}/{{numeric}}", vars), 'a"b\n/true/null/9');
		assert.deepEqual(JSON.parse(interpolateJsonTemplate('[{{name}},{{enabled}},{{empty}},{{numeric}}]', vars)), ['a"b\n', true, null, 9]);
	});

	it("reads nested dynamic indexes, nested index paths and array length", () => {
		const vars = context();
		assert.equal(readVariable("data.users[i].items[j].name", vars), "Alice");
		assert.equal(readVariable("data.users.length", vars), 1);
		assert.equal(readVariable("ids[indexes[j]]", vars), 20);
		assert.equal(readVariable("ids[0]", vars), 10);
		assert.equal(interpolateTemplates("{{data.users[i].items[j]}}/{{ids.length}}", vars), '{"name":"Alice","id":7}/2');
	});

	it("preserves complete legacy names before attempting path parsing", () => {
		const vars = {...context(), "data.users[i].items[j].name": "legacy", "odd key": "works"};
		assert.equal(readVariable("data.users[i].items[j].name", vars), "legacy");
		assert.equal(interpolateTemplates("{{odd key}}", vars), "works");
	});

	it("reports missing fields, bounds and invalid indexes as 400", () => {
		const vars = context();
		badRequest(() => readVariable("missing", vars), /missing/);
		badRequest(() => readVariable("data.nope", vars), /data.nope/);
		badRequest(() => readVariable("ids[2]", vars), /越界/);
		badRequest(() => readVariable("ids[-1]", vars), /索引/);
		badRequest(() => readVariable("ids[1.5]", vars), /索引/);
		badRequest(() => readVariable("ids[numericText]", {...vars, numericText: "abc"}), /索引/);
		badRequest(() => readVariable("ids[i + 1]", vars), /路径|索引/);
		badRequest(() => readVariable("data.users()", vars), /路径/);
	});

	it("rejects prototype traversal even for own JSON properties", () => {
		const vars = context();
		vars.data = '{"constructor":{"prototype":{"polluted":true}},"__proto__":{"x":1}}';
		for (const path of ["data.__proto__.x", "data.constructor.prototype.polluted", "ids.map", "toString"]) {
			badRequest(() => readVariable(path, vars), /禁止|不存在|未定义/);
		}
	});

	it("keeps recursive text interpolation and circular-reference errors", () => {
		const vars = context() as Record<string, string>;
		vars.a = "{{b}}";
		vars.b = "{{data.users[i].items[j].name}}";
		assert.equal(interpolateTemplates("{{a}}", vars), "Alice");
		vars.b = "{{a}}";
		badRequest(() => interpolateTemplates("{{a}}", vars), /循环/);
	});

	it("preserves the environment selection hint for a missing path root", () => {
		const env = store.createEnvironment("test");
		store.putEnvVar({environmentId: env.id, key: "envData", value: '{"users":[]}'});
		badRequest(() => interpolateTemplates("{{envData.users}}", {}), /选择环境/);
	});
});

describe("loop JSON templates", () => {
	it("preserves unquoted value types and safely escapes string placeholders", () => {
		const result = JSON.parse(interpolateJsonTemplate('{"user":{{data.users[i]}},"ids":{{ids}},"index":{{i}},"text":{{numericText}},"quoted":"{{ids}}","note":"prefix {{note}}"}', context()));
		assert.deepEqual(result, {user: {items: [{name: "Alice", id: 7}], enabled: true}, ids: [10, 20], index: 0, text: "12", quoted: "[10,20]", note: 'prefix a"b\n@integer(1,1)'});
	});

	it("runs Mock.js on safe JSON before injecting any variable value", () => {
		const vars = context();
		const result = JSON.parse(interpolateJsonTemplate('{"n":"@integer(9,9)","note":"{{note}}","user":{{data.users[0]}}}', vars, text => {
			assert.doesNotThrow(() => JSON.parse(text));
			assert.equal(text.includes(vars.note), false);
			return applyMockJs(text);
		}));
		assert.equal(result.n, 9);
		assert.equal(result.note, vars.note);
		assert.equal(result.user.items[0].name, "Alice");
	});

	it("preserves placeholders replicated by Mock.js array rules", () => {
		const result = JSON.parse(interpolateJsonTemplate('{"items|2":[{"user":{{data.users[i]}},"note":"{{note}}"}]}', context(), applyMockJs));
		assert.equal(result.items.length, 2);
		assert.deepEqual(result.items[0], result.items[1]);
		assert.equal(result.items[0].note, context().note);
	});

	it("validates JSON syntax and marked JSON values", () => {
		badRequest(() => interpolateJsonTemplate('{"x":{{ids}} trailing}', context()), /JSON/);
		const vars = context();
		vars.ids = "not json";
		badRequest(() => readVariable("ids", vars), /ids.*JSON|JSON.*ids/);
	});

	it("formats templates while keeping unquoted placeholders and quoted literals", () => {
		const text = '{"a":{{ data.users[i] }},"b":"literal {{ids}}","c":[{{ids}},true]}';
		const formatted = formatJsonTemplate(text, 2);
		assert.ok(formatted.includes('"a": {{ data.users[i] }}'));
		assert.ok(formatted.includes('"b": "literal {{ids}}"'));
		assert.deepEqual(JSON.parse(interpolateJsonTemplate(formatted, context())), JSON.parse(interpolateJsonTemplate(text, context())));
	});

	it("lists nested arrays and hints for configured dynamic index paths", () => {
		const variables = [{name: "data", valueType: "json" as const, value: context().data}, {name: "ids", valueType: "json" as const, value: "[1,2]"}, {name: "text", valueType: "text" as const, value: "hello"}];
		assert.deepEqual(listArrayPaths(variables), ["data.users", "data.users[0].items", "ids"]);
		const hints = listLoopVariableHints(variables, [{name: "i", arrayPath: "data.users", mode: "increment"}, {name: "j", arrayPath: "data.users[i].items", mode: "random"}]);
		for (const hint of ["data", "text", "i", "j", "data.users.length", "data.users[i].items", "data.users[i].items[j].name", "ids.length"]) assert.ok(hints.includes(hint), hint);
		assert.deepEqual(listArrayPaths([{name: "editing", valueType: "json", value: "{"}]), []);
	});
});

describe("precise HTTP variables", () => {
	it("keeps exact numeric tokens through templates, Mock.js and nested paths", () => {
		const vars = {data: '{"id":9007199254740993,"price":0.123456789012345678901}'};
		markJsonVariables(vars, ["data"]);
		assert.equal(readVariable("data.id", vars), 9007199254740993n);
		assert.equal(interpolateTemplates("{{data.id}}/{{data.price}}", vars), "9007199254740993/0.123456789012345678901");
		assert.equal(interpolateJsonTemplate('[{{data.id}},{{data.price}},9007199254740995,1e400,"@integer(1,1)"]', vars, applyMockJs),
			"[9007199254740993,0.123456789012345678901,9007199254740995,1e400,1]");
		assert.equal(formatJsonTemplate('[{{data.id}},9007199254740995,1e400]', 0), '[{{data.id}},9007199254740995,1e400]');
		assert.throws(() => readVariable("data.price.d", vars), /路径不存在/);
	});

	it("transfers type changes across the worker boundary", () => {
		const vars = {n:"1", old:"2"};
		markJsonVariables(vars, ["old"]);
		const worker = {...vars};
		markJsonVariables(worker, loopValues.jsonVariableKeys(vars));
		loopValues.writeVariable(worker, "n", 9007199254740993n);
		loopValues.writeVariable(worker, "old", "text");
		Object.assign(vars, worker);
		loopValues.replaceJsonVariableKeys(vars, loopValues.jsonVariableKeys(worker));
		assert.equal(readVariable("n", vars), 9007199254740993n);
		assert.equal(readVariable("old", vars), "text");
	});
});
