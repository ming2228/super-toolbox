import {it} from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import type COS from "cos-nodejs-sdk-v5";
import sharp from "sharp";
import * as convert from "../src/utils/convertUploadImage.js";
import {tencentCosRoutes} from "../src/routes/tencentCos.js";

function payload(fields: Record<string, string>, name = "报告.txt", body = Buffer.from("new content"), mime = "text/plain") {
	const boundary = "----cos-upload-naming";
	const pieces = Object.entries({connectionId: "test", Bucket: "bucket-125", Region: "ap-guangzhou", Prefix: "folder/", ...fields})
		.map(([key, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
	pieces.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), body, Buffer.from(`\r\n--${boundary}--\r\n`));
	return {headers: {"content-type": `multipart/form-data; boundary=${boundary}`}, payload: Buffer.concat(pieces)};
}
async function fixture(initial: Array<[string, Buffer]> = [], headError?: number, lateConflict = false) {
	const objects = new Map(initial);
	const client = {
		getObjectUrl(params: {Key: string}, callback: Function) {callback(null, {Url: "https://example.invalid/" + encodeURIComponent(params.Key)});},
		headObject(params: {Key: string}, callback: Function) {
			if (headError) callback({statusCode: headError, message: "head denied"});
			else if (objects.has(params.Key)) callback(null, {statusCode: 200});
			else {callback({statusCode: 404}); if (lateConflict) objects.set(params.Key, Buffer.from("created concurrently"));}
		},
		uploadFiles(params: {files: Array<{Key: string; Body: Buffer; Headers?: Record<string, string>}>}, callback: Function) {
			const conflict = params.files.find(file => file.Headers?.["x-cos-forbid-overwrite"] === "true" && objects.has(file.Key));
			if (conflict) {callback(null, {files: [{options: conflict, error: {statusCode: 409}}]}); return;}
			for (const file of params.files) objects.set(file.Key, file.Body);
			callback(null, {files: params.files.map(options => ({options, data: {Location: "example.invalid/" + options.Key}}))});
		}
	};
	const app = Fastify(); await app.register(multipart);
	await app.register(tencentCosRoutes, {cosClient: () => client as unknown as COS});
	return {app, objects};
}

it("keeps original basenames and changes only the extension when an image is converted", () => {
	assert.equal(convert.buildUploadObjectKey("folder/", "ignored", "报告.txt", undefined, false), "folder/报告.txt");
	assert.equal(convert.buildUploadObjectKey("folder/", "ignored", "README", undefined, false), "folder/README");
	assert.equal(convert.buildUploadObjectKey("folder/", "ignored", "photo.large.PNG", ".webp", false), "folder/photo.large.webp");
	assert.equal(convert.buildUploadObjectKey("folder/", "ignored", "C:\\fakepath\\photo.png", undefined, false), "folder/photo.png");
	assert.match(convert.buildUploadObjectKey("folder/", "pre", "a.png"), /^folder\/pre_\d+_[A-Za-z0-9]{8}\.png$/);
});

it("defaults to random naming and uploads with the original name when disabled", async () => {
	const f = await fixture();
	try {
		const random = (await f.app.inject({method: "POST", url: "/upload", ...payload({renamePrefix: "pre"})})).json();
		assert.equal(random.code, 200);
		assert.match(random.result.files[0].options.Key, /^folder\/pre_\d+_[A-Za-z0-9]{8}\.txt$/);
		const original = (await f.app.inject({method: "POST", url: "/upload", ...payload({randomName: "false", renamePrefix: "ignored", urlConfig: JSON.stringify({Sign: false})})})).json();
		assert.equal(original.code, 200);
		assert.equal(original.result.files[0].options.Key, "folder/报告.txt");
		assert.equal(original.result.files[0].data.url, "https://example.invalid/folder%2F%E6%8A%A5%E5%91%8A.txt");
		assert.equal(f.objects.get("folder/报告.txt")!.toString(), "new content");
	} finally {await f.app.close();}
});

it("reports a name conflict without uploading and overwrites only after explicit confirmation", async () => {
	const f = await fixture([["folder/报告.txt", Buffer.from("old content")]]);
	try {
		for (const overwrite of [undefined, "false"]) {
			const result = (await f.app.inject({method: "POST", url: "/upload", ...payload({randomName: "false", ...(overwrite ? {overwrite} : {})})})).json();
			assert.equal(result.code, 409);
			assert.equal(result.result.conflict.key, "folder/报告.txt");
			assert.equal(f.objects.get("folder/报告.txt")!.toString(), "old content");
		}
		const result = (await f.app.inject({method: "POST", url: "/upload", ...payload({randomName: "false", overwrite: "true"})})).json();
		assert.equal(result.code, 200);
		assert.equal(result.result.files[0].options.Key, "folder/报告.txt");
		assert.equal(f.objects.get("folder/报告.txt")!.toString(), "new content");
	} finally {await f.app.close();}
});

it("retains image conversion and prevents uploads when original-name existence checks fail", async () => {
	const f = await fixture();
	try {
		const png = await sharp({create: {width: 2, height: 2, channels: 3, background: "red"}}).png().toBuffer();
		const result = (await f.app.inject({method: "POST", url: "/upload", ...payload({randomName: "false", convert: JSON.stringify({format: "webp"})}, "image.png", png, "image/png")})).json();
		assert.equal(result.code, 200);
		assert.equal(result.result.files[0].options.Key, "folder/image.webp");
		assert.equal((await sharp(f.objects.get("folder/image.webp")!).metadata()).format, "webp");
	} finally {await f.app.close();}
	const blocked = await fixture([], 403);
	try {
		const result = (await blocked.app.inject({method: "POST", url: "/upload", ...payload({randomName: "false"})})).json();
		assert.equal(result.success, false);
		assert.equal(blocked.objects.size, 0);
	} finally {await blocked.app.close();}
});

it("asks for confirmation when a same-name object appears after the existence check", async () => {
	const f = await fixture([], undefined, true);
	try {
		const result = (await f.app.inject({method: "POST", url: "/upload", ...payload({randomName: "false"})})).json();
		assert.equal(result.code, 409);
		assert.equal(result.result.conflict.key, "folder/报告.txt");
		assert.equal(f.objects.get("folder/报告.txt")!.toString(), "created concurrently");
	} finally {await f.app.close();}
});
