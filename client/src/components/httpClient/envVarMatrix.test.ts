import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	ADD_ENVIRONMENT_VALUE,
	createEnvInitialRows,
	emptyValues,
	envValuePlaceholder,
	findDuplicateKeys,
	payloadFromRows,
	rowsFromMatrix,
	type EnvVarMatrixRow
} from "./envVarMatrix.ts";

describe("envVarMatrix", () => {
	it("exposes a sentinel that is not a real environment id", () => {
		assert.equal(ADD_ENVIRONMENT_VALUE, "__add_environment__");
	});

	it("rowsFromMatrix fills missing env values with empty string", () => {
		const rows = rowsFromMatrix(["host", "token"], [
			{id: "dev", values: {host: "http://dev"}},
			{id: "prod", values: {host: "http://prod", token: "p"}}
		]);
		assert.equal(rows.length, 2);
		assert.equal(rows[0].key, "host");
		assert.equal(rows[0].defaultValue, "");
		assert.equal(rows[0].values.dev, "http://dev");
		assert.equal(rows[0].values.prod, "http://prod");
		assert.equal(rows[1].key, "token");
		assert.equal(rows[1].values.dev, "");
		assert.equal(rows[1].values.prod, "p");
	});

	it("rowsFromMatrix copies per-key default values", () => {
		const rows = rowsFromMatrix(
			["host"],
			[{id: "dev", values: {host: ""}}],
			{host: "http://default"}
		);
		assert.equal(rows[0].defaultValue, "http://default");
	});

	it("payloadFromRows skips blank names and trims keys", () => {
		const rows: EnvVarMatrixRow[] = [
			{uid: "1", key: " host ", defaultValue: "d", values: {dev: "a"}},
			{uid: "2", key: "   ", defaultValue: "", values: {dev: "ignored"}}
		];
		assert.deepEqual(payloadFromRows(rows), [
			{key: "host", defaultValue: "d", values: {dev: "a"}}
		]);
	});

	it("keeps empty overrides distinct from masked values and omits the shared baseline on save", () => {
		const [row] = rowsFromMatrix(["host"], [
			{id: "dev", values: {host: "local"}, hiddenKeys: ["host"]},
			{id: "shared", values: {host: ""}, baseValues: {host: "remote"}, overrideKeys: ["host"]}
		]);
		assert.equal(row.baseValues?.shared, "remote");
		assert.deepEqual(payloadFromRows([row]), [{
			key: "host", defaultValue: "", values: {dev: "local", shared: ""},
			hidden: {dev: true, shared: false}, overridden: {dev: false, shared: true}
		}]);
	});

	it("findDuplicateKeys reports the first repeated trimmed name", () => {
		const rows: EnvVarMatrixRow[] = [
			{uid: "1", key: "host", defaultValue: "", values: {}},
			{uid: "2", key: " token ", defaultValue: "", values: {}},
			{uid: "3", key: "host", defaultValue: "", values: {}}
		];
		assert.equal(findDuplicateKeys(rows), "host");
		assert.equal(findDuplicateKeys(rows.slice(0, 2)), null);
	});

	it("createEnvInitialRows copies existing keys with empty default values", () => {
		assert.deepEqual(createEnvInitialRows(["host", "token"]), [
			{key: "host", value: ""},
			{key: "token", value: ""}
		]);
		assert.deepEqual(createEnvInitialRows(["host"], {host: "http://new"}), [
			{key: "host", value: "http://new"}
		]);
	});

	it("emptyValues maps every env id to empty string", () => {
		assert.deepEqual(emptyValues(["dev", "prod"]), {dev: "", prod: ""});
	});

	it("envValuePlaceholder uses the default when it is not empty", () => {
		assert.equal(envValuePlaceholder(""), "空字符串");
		assert.equal(envValuePlaceholder("http://default"), "http://default");
	});
});
