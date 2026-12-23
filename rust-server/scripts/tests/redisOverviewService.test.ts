import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {readRedisOverview} from "../core/utils/redisService.js";

describe("readRedisOverview", () => {
	it("uses INFO and CONFIG", async () => {
		const client = {
			async info() {
				return "redis_version:7.0.0\nrole:master\ndb0:keys=3,expires=0,avg_ttl=0\n";
			},
			async config() {
				return ["databases", "8"];
			}
		};
		const o = await readRedisOverview(client);
		assert.equal(o.version, "7.0.0");
		assert.equal(o.databases, 8);
		assert.equal(o.keyspace[0].keys, 3);
	});

	it("CONFIG failure leaves databases null", async () => {
		const client = {
			async info() {
				return "redis_version:7.0.0\n";
			},
			async config() {
				throw new Error("ERR unknown command");
			}
		};
		const o = await readRedisOverview(client);
		assert.equal(o.version, "7.0.0");
		assert.equal(o.databases, null);
	});
});
