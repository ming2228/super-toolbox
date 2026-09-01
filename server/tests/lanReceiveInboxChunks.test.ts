import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";

const INBOX_CHUNK_SIZE = 8 * 1024 * 1024;

let tmp: string;
let store: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-chunks-"));
	process.env.CONFIG_STORE_DIR = tmp;
	store = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-chunks-store-"));
});

afterEach(() => {
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
	fs.rmSync(store, {recursive: true, force: true});
});

async function buildApp() {
	const {localFilesRoutes} = await import("../src/routes/localFiles.js");
	const app = Fastify({bodyLimit: INBOX_CHUNK_SIZE + 1024 * 1024});
	await app.register(multipart, {limits: {fileSize: INBOX_CHUNK_SIZE + 1024 * 1024}});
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

function chunkPayload(fileId: string, index: number, data: Buffer) {
	const boundary = "----inbox";
	const head = Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="fileId"\r\n\r\n${fileId}\r\n` +
			`--${boundary}\r\nContent-Disposition: form-data; name="index"\r\n\r\n${index}\r\n` +
			`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="chunk"\r\nContent-Type: application/octet-stream\r\n\r\n`
	);
	const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
	return {
		headers: {"content-type": `multipart/form-data; boundary=${boundary}`},
		payload: Buffer.concat([head, data, tail])
	};
}

describe("lanReceiveInbox chunk sessions", () => {
	it("completes two chunks uploaded out of order", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			const init = json(
				await app.inject({
					method: "POST",
					url: "/localFiles/inbox/upload-init",
					payload: {relativePath: "a.mp4", size: INBOX_CHUNK_SIZE + 3, chunkSize: INBOX_CHUNK_SIZE}
				})
			);
			assert.equal(init.code, 200);
			const {fileId, name} = init.result as {fileId: string; name: string};
			assert.equal(name, "a.mp4");

			const last = chunkPayload(fileId, 1, Buffer.from("abc"));
			assert.equal(
				json(
					await app.inject({
						method: "POST",
						url: "/localFiles/inbox/upload-chunk",
						headers: last.headers,
						payload: last.payload
					})
				).code,
				200
			);

			const first = chunkPayload(fileId, 0, Buffer.alloc(INBOX_CHUNK_SIZE, 1));
			assert.equal(
				json(
					await app.inject({
						method: "POST",
						url: "/localFiles/inbox/upload-chunk",
						headers: first.headers,
						payload: first.payload
					})
				).code,
				200
			);

			const done = json(
				await app.inject({
					method: "POST",
					url: "/localFiles/inbox/upload-complete",
					payload: {fileId}
				})
			);
			assert.equal(done.code, 200);
			assert.equal((done.result as {name: string}).name, "a.mp4");
			assert.equal(
				Buffer.compare(
					fs.readFileSync(path.join(store, "a.mp4")),
					Buffer.concat([Buffer.alloc(INBOX_CHUNK_SIZE, 1), Buffer.from("abc")])
				),
				0
			);
		} finally {
			await app.close();
		}
	});

	it("re-uploading the same chunk returns 200 and leaves bytes unchanged", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			const init = json(
				await app.inject({
					method: "POST",
					url: "/localFiles/inbox/upload-init",
					payload: {relativePath: "b.mp4", size: INBOX_CHUNK_SIZE + 1, chunkSize: INBOX_CHUNK_SIZE}
				})
			);
			assert.equal(init.code, 200);
			const {fileId} = init.result as {fileId: string};

			const first = chunkPayload(fileId, 0, Buffer.alloc(INBOX_CHUNK_SIZE, 1));
			assert.equal(
				json(
					await app.inject({
						method: "POST",
						url: "/localFiles/inbox/upload-chunk",
						headers: first.headers,
						payload: first.payload
					})
				).code,
				200
			);
			const chunkPath = path.join(store, ".inbox-chunks", fileId, "0");
			const afterFirst = fs.readFileSync(chunkPath);

			const second = chunkPayload(fileId, 0, Buffer.alloc(INBOX_CHUNK_SIZE, 2));
			assert.equal(
				json(
					await app.inject({
						method: "POST",
						url: "/localFiles/inbox/upload-chunk",
						headers: second.headers,
						payload: second.payload
					})
				).code,
				200
			);
			assert.equal(Buffer.compare(fs.readFileSync(chunkPath), afterFirst), 0);
			assert.equal(afterFirst[0], 1);
		} finally {
			await app.close();
		}
	});

	it("complete with a missing chunk is 400 and does not create destAbs", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			const init = json(
				await app.inject({
					method: "POST",
					url: "/localFiles/inbox/upload-init",
					payload: {relativePath: "c.mp4", size: INBOX_CHUNK_SIZE + 1, chunkSize: INBOX_CHUNK_SIZE}
				})
			);
			assert.equal(init.code, 200);
			const {fileId, name} = init.result as {fileId: string; name: string};
			assert.equal(fs.existsSync(path.join(store, name)), false);

			const only = chunkPayload(fileId, 0, Buffer.alloc(INBOX_CHUNK_SIZE, 1));
			assert.equal(
				json(
					await app.inject({
						method: "POST",
						url: "/localFiles/inbox/upload-chunk",
						headers: only.headers,
						payload: only.payload
					})
				).code,
				200
			);

			const done = json(
				await app.inject({
					method: "POST",
					url: "/localFiles/inbox/upload-complete",
					payload: {fileId}
				})
			);
			assert.equal(done.code, 400);
			assert.equal(fs.existsSync(path.join(store, name)), false);
		} finally {
			await app.close();
		}
	});

	it("two inits of the same relativePath reserve unique names", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			const first = json(
				await app.inject({
					method: "POST",
					url: "/localFiles/inbox/upload-init",
					payload: {relativePath: "a.mp4", size: INBOX_CHUNK_SIZE + 1, chunkSize: INBOX_CHUNK_SIZE}
				})
			);
			const second = json(
				await app.inject({
					method: "POST",
					url: "/localFiles/inbox/upload-init",
					payload: {relativePath: "a.mp4", size: INBOX_CHUNK_SIZE + 1, chunkSize: INBOX_CHUNK_SIZE}
				})
			);
			assert.equal(first.code, 200);
			assert.equal(second.code, 200);
			assert.equal((first.result as {name: string}).name, "a.mp4");
			assert.equal((second.result as {name: string}).name, "a (1).mp4");
			assert.equal(fs.existsSync(path.join(store, "a.mp4")), false);
			assert.equal(fs.existsSync(path.join(store, "a (1).mp4")), false);
		} finally {
			await app.close();
		}
	});

	it("disable then init is 403", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			assert.equal(json(await app.inject({method: "POST", url: "/localFiles/inbox/disable"})).code, 200);
			const init = json(
				await app.inject({
					method: "POST",
					url: "/localFiles/inbox/upload-init",
					payload: {relativePath: "a.mp4", size: INBOX_CHUNK_SIZE + 1, chunkSize: INBOX_CHUNK_SIZE}
				})
			);
			assert.equal(init.code, 403);
		} finally {
			await app.close();
		}
	});

	it("list skips .inbox-chunks after it is created on disk", async () => {
		const app = await buildApp();
		try {
			await enableStore(app);
			fs.mkdirSync(path.join(store, ".inbox-chunks"));
			const listed = json(await app.inject({method: "GET", url: "/localFiles/inbox/list"}));
			assert.equal(listed.code, 200);
			const rows = listed.result as {name: string}[];
			assert.equal(rows.some((r) => r.name === ".inbox-chunks"), false);
		} finally {
			await app.close();
		}
	});
});
