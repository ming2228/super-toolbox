import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {coerceIfThen, ifThenSelectOptions} from "./ifThen.ts";

describe("ifThen", () => {
	it("hides 视为失败 when fail is not allowed", () => {
		assert.deepEqual(ifThenSelectOptions(false), [{value: "skipRest", label: "跳过后续"}]);
		assert.equal(ifThenSelectOptions(true).some((o) => o.value === "fail"), true);
	});

	it("coerces stored fail to skipRest when fail is not allowed", () => {
		assert.equal(coerceIfThen("fail", false), "skipRest");
		assert.equal(coerceIfThen("fail", true), "fail");
		assert.equal(coerceIfThen("skipRest", false), "skipRest");
	});
});
