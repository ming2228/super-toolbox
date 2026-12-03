import assert from "node:assert/strict";
import {after, before, it} from "node:test";
import Fastify from "fastify";
import {formatRoutes} from "../src/routes/format.js";

const app = Fastify();
before(async () => {
  await app.register(formatRoutes, {prefix: "/json"});
});
after(async () => {
  await app.close();
});

async function post(operation: string, payload: object = {}) {
  const response = await app.inject({method: "POST", url: "/json/" + operation, payload});
  assert.equal(response.statusCode, 200);
  return response.json();
}

it("uses the selected timestamp input unit and preserves the legacy omitted-unit behavior", async () => {
  assert.equal((await post("timestamp", {input: "1000", unit: "ms"})).result.iso, "1970-01-01T00:00:01.000Z");
  assert.equal((await post("timestamp", {input: 1000, unit: "s"})).result.iso, "1970-01-01T00:16:40.000Z");
  assert.equal((await post("timestamp", {input: "-1", unit: "ms"})).result.iso, "1969-12-31T23:59:59.999Z");
  assert.equal((await post("timestamp", {input: "1000"})).result.iso, "1970-01-01T00:16:40.000Z");
  assert.equal((await post("timestamp", {input: "1796189929354"})).result.iso, "2026-12-02T05:38:49.354Z");
});

it("automatically recognizes the supported local date formats", async () => {
  const formats = [
    {inputs: ["2026", "2026年"], expected: new Date(2026, 0, 1)},
    {inputs: ["2026-12", "2026/12", "2026年-12月", "2026年12月"], expected: new Date(2026, 11, 1)},
    {inputs: ["2026-12-02", "2026/12/02", "2026年12月02日"], expected: new Date(2026, 11, 2)},
    {inputs: ["2026-12-02 13:38", "2026/12/02 13:38", "2026年12月02日 13:38"], expected: new Date(2026, 11, 2, 13, 38)},
    {inputs: ["2026-12-02 13:38:49", "2026/12/02 13:38:49", "2026年12月02日 13:38:49"], expected: new Date(2026, 11, 2, 13, 38, 49)},
    {inputs: ["2000-02-29"], expected: new Date(2000, 1, 29)}
  ];
  for (const {inputs, expected} of formats) {
    for (const input of inputs) {
      const result = await post("timeToTimestamp", {input, unit: "ms"});
      assert.equal(result.code, 200, input);
      assert.equal(result.result, String(expected.getTime()), input);
    }
  }
});

it("honors ISO offsets and returns timestamps in the chosen output unit", async () => {
  const input = "2026-12-02T05:38:49.354Z";
  assert.equal((await post("timeToTimestamp", {input})).result, "1796189929354");
  assert.equal((await post("timeToTimestamp", {input, unit: "s"})).result, "1796189929");
  assert.equal((await post("timeToTimestamp", {input: "2026-12-02T13:38:49.354+08:00"})).result, "1796189929354");
  assert.equal((await post("timeToTimestamp", {input: "1970-01-01T00:00:00.000Z"})).result, "0");
  assert.equal((await post("timeToTimestamp", {input: "1969-12-31T23:59:59.999Z", unit: "s"})).result, "-1");
});

it("rejects invalid dates, out-of-range timestamps and unsupported units", async () => {
  for (const input of ["2026-02-29", "1900/02/29", "2026-13", "2026年12月00日", "2026-12-02 24:00", "2026-12-02 00:60", "2026-12-02T05:38:60.354Z", "2026-02-30T05:38:49.354Z", "2026-12-02T05:38:49.354+24:00", "2026/12-02"]) {
    assert.equal((await post("timeToTimestamp", {input})).code, 400, input);
  }
  for (const input of ["", "1.5", "123abc", "8640000000000001", null]) {
    assert.equal((await post("timestamp", {input, unit: "ms"})).code, 400, String(input));
  }
  assert.equal((await post("timestamp", {input: 1, unit: "minutes"})).code, 400);
  assert.equal((await post("timeToTimestamp", {input: "2026", unit: "minutes"})).code, 400);
});

it("generates distinct Snowflake IDs and version 4 UUIDs as strings", async () => {
  const first = (await post("snowflake")).result;
  const second = (await post("snowflake")).result;
  assert.match(first, /^\d+$/);
  assert.match(second, /^\d+$/);
  assert.ok(BigInt(second) > BigInt(first));

  const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
  const oldUuid = (await post("uuid")).result;
  const newUuid = (await post("uuid")).result;
  assert.match(oldUuid, uuidPattern);
  assert.match(newUuid, uuidPattern);
  assert.notEqual(oldUuid, newUuid);
});
