import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {parseDatabasesConfig, parseRedisOverview} from "../core/utils/redisInfoParse.js";

const SAMPLE = `# Server
redis_version:7.2.4
uptime_in_seconds:3600
tcp_port:6379

# Replication
role:master

# Clients
connected_clients:3

# Memory
used_memory:1048576
used_memory_peak:2097152
maxmemory:0
mem_fragmentation_ratio:1.23

# Stats
instantaneous_ops_per_sec:8
keyspace_hits:10
keyspace_misses:0

# Keyspace
db0:keys=12,expires=2,avg_ttl=5000
db2:keys=1,expires=0,avg_ttl=0
`;

describe("parseRedisOverview", () => {
	it("parses INFO sections and keyspace", () => {
		const o = parseRedisOverview(SAMPLE, 16);
		assert.equal(o.version, "7.2.4");
		assert.equal(o.role, "master");
		assert.equal(o.uptimeSec, 3600);
		assert.equal(o.tcpPort, 6379);
		assert.equal(o.usedMemory, 1048576);
		assert.equal(o.usedMemoryPeak, 2097152);
		assert.equal(o.maxMemory, 0);
		assert.equal(o.fragmentationRatio, 1.23);
		assert.equal(o.connectedClients, 3);
		assert.equal(o.opsPerSec, 8);
		assert.equal(o.keyspaceHits, 10);
		assert.equal(o.keyspaceMisses, 0);
		assert.equal(o.databases, 16);
		assert.deepEqual(o.keyspace, [
			{db: 0, keys: 12, expires: 2},
			{db: 2, keys: 1, expires: 0}
		]);
	});

	it("missing fields become null", () => {
		const o = parseRedisOverview("redis_version:6.0.0\n", null);
		assert.equal(o.version, "6.0.0");
		assert.equal(o.role, null);
		assert.equal(o.databases, null);
		assert.deepEqual(o.keyspace, []);
	});
});

describe("parseDatabasesConfig", () => {
	it("reads ioredis pair array", () => {
		assert.equal(parseDatabasesConfig(["databases", "16"]), 16);
	});
	it("returns null on junk", () => {
		assert.equal(parseDatabasesConfig(null), null);
		assert.equal(parseDatabasesConfig(["databases", "x"]), null);
	});
});
