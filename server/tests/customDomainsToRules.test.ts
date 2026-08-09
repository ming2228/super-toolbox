import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {customDomainsToRules} from "../src/utils/cosClient.js";

describe("customDomainsToRules", () => {
	it("maps bucket custom domains to DomainRule entries", () => {
		const rules = customDomainsToRules(
			{
				"bucket-125": [
					{name: "cdn.example.com", type: "REST"},
					{name: "img.example.com", type: "WEBSITE"}
				],
				"other-125": [{name: "other.example.com", type: "REST"}]
			},
			"bucket-125"
		);

		assert.deepEqual(rules, [
			{Status: "ENABLED", Name: "cdn.example.com", Type: "REST"},
			{Status: "ENABLED", Name: "img.example.com", Type: "WEBSITE"}
		]);
	});

	it("returns empty array when bucket has no custom domains", () => {
		assert.deepEqual(customDomainsToRules({"bucket-125": [{name: "x.com", type: "REST"}]}, "missing-125"), []);
		assert.deepEqual(customDomainsToRules({}, "bucket-125"), []);
	});
});
