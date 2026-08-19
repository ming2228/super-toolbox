import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import sharp from "sharp";
import {DEFAULT_IMAGE_CONVERT_CONFIG} from "../src/utils/imageConvertConfig.js";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "preview-convert-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

async function buildApp() {
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	ensureVaultDb();
	const {tencentCosRoutes} = await import("../src/routes/tencentCos.js");
	const app = Fastify();
	await app.register(multipart, {limits: {fileSize: 1024 * 1024 * 10}});
	await app.register(tencentCosRoutes, {prefix: "/tencentCos"});
	return app;
}

function multipartBody(fields: Record<string, string>, file: {name: string; mime: string; body: Buffer}) {
	const boundary = "----testboundary";
	const chunks: Buffer[] = [];
	for (const [key, value] of Object.entries(fields)) {
		chunks.push(Buffer.from(
			`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
		));
	}
	chunks.push(Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.mime}\r\n\r\n`
	));
	chunks.push(file.body);
	chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
	return {
		payload: Buffer.concat(chunks),
		headers: {"content-type": `multipart/form-data; boundary=${boundary}`}
	};
}

describe("POST /tencentCos/previewConvert", () => {
	it("returns converted webp bytes and rejects format none", async () => {
		const app = await buildApp();
		const png = await sharp({
			create: {width: 2, height: 2, channels: 4, background: {r: 0, g: 255, b: 0, alpha: 1}}
		}).png().toBuffer();

		const noneReq = multipartBody(
			{convert: JSON.stringify({...DEFAULT_IMAGE_CONVERT_CONFIG, format: "none"})},
			{name: "a.png", mime: "image/png", body: png}
		);
		const noneRes = await app.inject({
			method: "POST",
			url: "/tencentCos/previewConvert",
			...noneReq
		});
		assert.equal(JSON.parse(noneRes.body).code, 400);

		const webpReq = multipartBody(
			{convert: JSON.stringify({...DEFAULT_IMAGE_CONVERT_CONFIG, format: "webp", webpLossless: true})},
			{name: "a.png", mime: "image/png", body: png}
		);
		const webpRes = await app.inject({
			method: "POST",
			url: "/tencentCos/previewConvert",
			...webpReq
		});
		assert.equal(webpRes.statusCode, 200);
		assert.match(String(webpRes.headers["content-type"]), /image\/webp/);
		const meta = await sharp(webpRes.rawPayload).metadata();
		assert.equal(meta.format, "webp");
		await app.close();
	});
});
