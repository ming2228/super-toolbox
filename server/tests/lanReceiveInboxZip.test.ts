import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import {BlobWriter, Uint8ArrayReader, ZipWriter, configure} from "@zip.js/zip.js";

configure({useWebWorkers: false});

let tmp: string;
let store: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-zip-"));
	process.env.CONFIG_STORE_DIR = tmp;
	store = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-zip-store-"));
});

afterEach(() => {
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
	fs.rmSync(store, {recursive: true, force: true});
});

async function buildApp() {
	const {localFilesRoutes} = await import("../src/routes/localFiles.js");
	const app = Fastify({bodyLimit: 1024 * 1024});
	await app.register(multipart, {limits: {fileSize: 1024 * 1024}});
	await app.register(localFilesRoutes, {prefix: "/localFiles"});
	return app;
}

function json(res: {body: string}) {
	return JSON.parse(res.body) as {
		code: number;
		message?: string;
		result?: Record<string, unknown> | unknown[] | null;
	};
}

async function enableStore(app: Awaited<ReturnType<typeof buildApp>>) {
	const settings = await app.inject({
		method: "POST",
		url: "/localFiles/inbox/settings",
		payload: {storagePath: store}
	});
	assert.equal(json(settings).code, 200);
	const enabled = await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
	assert.equal(json(enabled).code, 200);
}

async function makeZip(files: {name: string; text: string}[]): Promise<Uint8Array> {
	const blobWriter = new BlobWriter("application/zip");
	const zipWriter = new ZipWriter(blobWriter);
	try {
		for (const file of files) {
			await zipWriter.add(file.name, new Uint8ArrayReader(new TextEncoder().encode(file.text)));
		}
		await zipWriter.close();
	} catch (err) {
		try {
			await zipWriter.close();
		} catch {
			/* ignore */
		}
		throw err;
	}
	const blob = await blobWriter.getData();
	return new Uint8Array(await blob.arrayBuffer());
}

function zipPayload(filename: string, bytes: Uint8Array) {
	const boundary = "----inbox";
	const head = Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`
	);
	const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
	return {
		headers: {"content-type": `multipart/form-data; boundary=${boundary}`},
		payload: Buffer.concat([head, Buffer.from(bytes), tail])
	};
}

function storeHasFileNamed(dir: string, name: string): boolean {
	if (!fs.existsSync(dir)) return false;
	for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
		const abs = path.join(dir, ent.name);
		if (ent.isFile() && ent.name === name) return true;
		if (ent.isDirectory() && storeHasFileNamed(abs, name)) return true;
	}
	return false;
}

describe("lanReceiveInbox zip extract", () => {
	it("extracts dir/a.txt from upload-zip into store", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			const bytes = await makeZip([{name: "dir/a.txt", text: "hi"}]);
			const form = zipPayload("batch.zip", bytes);
			const up = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/upload-zip",
				headers: form.headers,
				payload: form.payload
			});
			const body = json(up);
			assert.equal(body.code, 200);
			assert.ok(
				Array.isArray(body.result) === false &&
					body.result &&
					Array.isArray((body.result as {names?: unknown}).names) &&
					((body.result as {names: string[]}).names).includes("dir/a.txt")
			);
			assert.equal(fs.readFileSync(path.join(store, "dir", "a.txt"), "utf8"), "hi");
		} finally {
			await app.close();
		}
	});

	it("rolls back prior entries when a later zip path is illegal", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			const bytes = await makeZip([
				{name: "dir/a.txt", text: "hi"},
				{name: "../x.txt", text: "nope"}
			]);
			const form = zipPayload("mixed.zip", bytes);
			const up = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/upload-zip",
				headers: form.headers,
				payload: form.payload
			});
			assert.equal(json(up).code, 400);
			assert.equal(fs.existsSync(path.join(store, "dir", "a.txt")), false);
			assert.equal(storeHasFileNamed(store, "x.txt"), false);
		} finally {
			await app.close();
		}
	});

	it("rejects zip entry ../x.txt with 400 and writes no x.txt", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			const bytes = await makeZip([{name: "../x.txt", text: "nope"}]);
			const form = zipPayload("evil.zip", bytes);
			const up = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/upload-zip",
				headers: form.headers,
				payload: form.payload
			});
			assert.equal(json(up).code, 400);
			assert.equal(storeHasFileNamed(store, "x.txt"), false);
		} finally {
			await app.close();
		}
	});

	it("concurrent extracts of the same basename write unique dests", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			const {extractInboxZipBuffer} = await import("../src/utils/lanReceiveInboxZip.js");
			const zipA = await makeZip([{name: "a.txt", text: "aaa"}]);
			const zipB = await makeZip([{name: "a.txt", text: "bbb"}]);
			const [ra, rb] = await Promise.all([
				extractInboxZipBuffer(zipA),
				extractInboxZipBuffer(zipB)
			]);
			const names = [...ra.names, ...rb.names].sort();
			assert.equal(names.length, 2);
			assert.notEqual(names[0], names[1]);
			const texts = names.map((n) => fs.readFileSync(path.join(store, n), "utf8")).sort();
			assert.deepEqual(texts, ["aaa", "bbb"]);
		} finally {
			await app.close();
		}
	});
});
