import assert from "node:assert/strict";
import {it} from "node:test";
import {mysqlFunctions} from "./mysqlFunctions.ts";

const names = mysqlFunctions.map(fn => fn.name);

it("offers each function once with a lowercase name, full signature and Chinese hint", () => {
	assert.equal(new Set(names).size, names.length);
	for (const {name, signature, description} of mysqlFunctions) {
		assert.match(name, /^[a-z][a-z0-9_]*$/);
		assert.ok(signature.startsWith(name + "(") && signature.endsWith(")"), signature);
		assert.match(description, /\p{Script=Han}/u);
	}
});

it("prioritizes common date completions", () => {
	assert.deepEqual(names.filter(name => name.startsWith("date")).slice(0, 5),
		["date_format", "date_add", "date_sub", "datediff", "date"]);
});

it("covers expression functions without suggesting statements or table functions", () => {
	for (const name of ["concat_ws", "round", "ifnull", "count", "json_extract", "row_number", "now"]) {
		assert.ok(names.includes(name), name);
	}
	for (const name of ["select", "where", "json_table"]) {
		assert.ok(!names.includes(name), name);
	}
});
