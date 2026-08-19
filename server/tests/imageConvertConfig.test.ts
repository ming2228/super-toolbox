import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "img-convert-cfg-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

async function load() {
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	ensureVaultDb();
	return import("../src/utils/imageConvertConfig.js");
}

describe("imageConvertConfig", () => {
	it("normalize fills defaults for missing/invalid fields", async () => {
		const {normalizeImageConvertConfig, DEFAULT_IMAGE_CONVERT_CONFIG} = await load();
		assert.deepEqual(normalizeImageConvertConfig(null), DEFAULT_IMAGE_CONVERT_CONFIG);
		assert.deepEqual(normalizeImageConvertConfig("nope"), DEFAULT_IMAGE_CONVERT_CONFIG);
		assert.deepEqual(normalizeImageConvertConfig({format: "avif", jpegQuality: 0, webpQuality: 101, webpLossless: "yes", matteColor: "white"}), {
			format: "none",
			jpegQuality: 100,
			webpLossless: true,
			webpQuality: 100,
			matteColor: "#ffffff"
		});
		assert.deepEqual(normalizeImageConvertConfig({
			format: "JPEG",
			jpegQuality: 85,
			webpLossless: false,
			webpQuality: 70,
			matteColor: "#ABC"
		}), DEFAULT_IMAGE_CONVERT_CONFIG);
		assert.equal(normalizeImageConvertConfig({format: "webp", jpegQuality: 90, webpLossless: false, webpQuality: 80, matteColor: "#00ff00"}).matteColor, "#00ff00");
		assert.equal(normalizeImageConvertConfig({format: "jpeg", jpegQuality: 1, webpLossless: false, webpQuality: 100, matteColor: "#FFFFFF"}).matteColor, "#ffffff");
	});

	it("get returns defaults when row missing or JSON invalid", async () => {
		const cfg = await load();
		const {ensureVaultDb, upsertConfig} = await import("../src/utils/vaultDb.js");
		ensureVaultDb();
		assert.deepEqual(cfg.getImageConvertConfig(), cfg.DEFAULT_IMAGE_CONVERT_CONFIG);
		upsertConfig("cos_image_convert", "{not json", "x");
		assert.deepEqual(cfg.getImageConvertConfig(), cfg.DEFAULT_IMAGE_CONVERT_CONFIG);
	});

	it("save merges partial then round-trips", async () => {
		const cfg = await load();
		const saved = cfg.saveImageConvertConfig({format: "jpeg", jpegQuality: 92});
		assert.equal(saved.format, "jpeg");
		assert.equal(saved.jpegQuality, 92);
		assert.equal(saved.webpLossless, true);
		assert.equal(saved.matteColor, "#ffffff");
		assert.deepEqual(cfg.getImageConvertConfig(), saved);
		const saved2 = cfg.saveImageConvertConfig({matteColor: "#112233"});
		assert.equal(saved2.format, "jpeg");
		assert.equal(saved2.matteColor, "#112233");
	});
});
