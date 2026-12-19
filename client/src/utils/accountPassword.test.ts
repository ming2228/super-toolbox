import assert from "node:assert/strict";
import {it} from "node:test";
import {newPasswordRule, sameAccountName} from "./accountPassword.ts";

it("counts Unicode code points for new account passwords", () => {
	for (const length of [7, 8, 128, 129]) {
		assert.equal(newPasswordRule.pattern.test("😀".repeat(length)), length === 8 || length === 128);
	}
});

it("rejects whitespace anywhere in a new account password", () => {
	for (const space of [" ", "\t", "\n", "\u0085", "\u00a0", "\u3000", "\ufeff"]) {
		for (const value of [space + "password", "pass" + space + "word", "password" + space]) {
			assert.equal(newPasswordRule.pattern.test(value), false);
		}
	}
});

it("only ignores ASCII case when identifying the session affected by recovery", () => {
	assert.equal(sameAccountName(" ROOT ", "root"), true);
	assert.equal(sameAccountName("用户A", "用户a"), true);
	assert.equal(sameAccountName("Ä", "ä"), false);
	assert.equal(sameAccountName("root", "alice"), false);
});
