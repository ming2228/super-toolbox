import {test} from "node:test";
import assert from "node:assert/strict";
import {analyzeHttpScript} from "./httpScript.ts";

test("HTTP syntax mirrors an async function body and preserves UTF-16 positions", () => {
	assert.equal(analyzeHttpScript("await Promise.resolve(); return 9007199254740993n; // done").error, undefined);
	for (const source of ["const pm = {};", "import x from 'x'", "} {", "if (true) {"]) {
		assert.ok(analyzeHttpScript(source).error, source);
	}
	const source = "// 😀\r\nconst x = ;";
	const error = analyzeHttpScript(source).error!;
	assert.equal(error.line, 2);
	assert.equal(error.column, 11);
	assert.equal(error.pos, source.indexOf(";"));
});

test("static analysis reads direct pm calls, ignores comments, strings and dynamic keys, never runs code", () => {
	const result = analyzeHttpScript(`
		throw Error("never executed");
		// pm.sendRequest({})
		"pm.test()";
		pm.environment.get("token");
		pm["environment"].get("token");
		pm.environment.get(input);
		pm.environment.set("amount", decimal("0.1"));
		await pm.sendRequest({});
		pm.test("ok", () => pm.response?.code === 200);
	`);
	assert.deepEqual(result, {error: undefined, reads: ["token"], writes: ["amount"], response: true, requests: 1, tests: 1});
});
