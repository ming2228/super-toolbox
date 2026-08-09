import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";

let tmpDir: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-store-"));
	process.env.CONFIG_STORE_DIR = tmpDir;
});

afterEach(() => {
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmpDir, {recursive: true, force: true});
});

describe("configStore", () => {
	it("creates default config with localFiles only", async () => {
		const {loadConfigFile} = await import("../src/utils/configStore.js");
		const cfg = loadConfigFile();
		assert.equal(cfg.version, 1);
		assert.ok(cfg.localFiles);
		assert.equal((cfg as Record<string, unknown>).redis, undefined);
		assert.equal((cfg as Record<string, unknown>).security, undefined);
	});

	it("strips redis and security on load and persists cleanup", async () => {
		const configPath = path.join(tmpDir, "configs.json");
		fs.writeFileSync(
			configPath,
			JSON.stringify(
				{
					version: 1,
					security: {masterPasswordEnabled: true, masterPasswordSalt: "x", masterPasswordVerifier: "y"},
					redis: {connections: [{id: "1", name: "old"}]},
					localFiles: {projects: []}
				},
				null,
				2
			)
		);

		const {loadConfigFile} = await import("../src/utils/configStore.js");
		const cfg = loadConfigFile();
		assert.equal((cfg as Record<string, unknown>).redis, undefined);
		assert.equal((cfg as Record<string, unknown>).security, undefined);
		assert.ok(cfg.localFiles);

		const onDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
		assert.equal(onDisk.redis, undefined);
		assert.equal(onDisk.security, undefined);
		assert.ok(onDisk.localFiles);
	});

	it("saveConfigFileMutate strips legacy sections on write", async () => {
		const {loadConfigFile, saveConfigFileMutate} = await import("../src/utils/configStore.js");
		loadConfigFile();
		saveConfigFileMutate((cfg) => {
			(cfg as Record<string, unknown>).redis = {connections: []};
			(cfg as Record<string, unknown>).security = {masterPasswordEnabled: false};
		});

		const onDisk = JSON.parse(fs.readFileSync(path.join(tmpDir, "configs.json"), "utf8"));
		assert.equal(onDisk.redis, undefined);
		assert.equal(onDisk.security, undefined);
	});
});
