import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";

let tmp: string;
let store: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-routes-"));
	process.env.CONFIG_STORE_DIR = tmp;
	store = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-store-"));
});

afterEach(() => {
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
	fs.rmSync(store, {recursive: true, force: true});
});

async function buildApp() {
	const {localFilesRoutes} = await import("../src/routes/localFiles.js");
	const {isLoopbackProxyAddress} = await import("../src/utils/lanReceiveInbox.js");
	const app = Fastify({trustProxy: isLoopbackProxyAddress});
	await app.register(multipart);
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

function filePayload(filename: string, body: string, relativePath?: string) {
	const boundary = "----inbox";
	const parts = [
		`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${body}\r\n`
	];
	if (relativePath) {
		parts.unshift(
			`--${boundary}\r\nContent-Disposition: form-data; name="relativePath"\r\n\r\n${relativePath}\r\n`
		);
	}
	parts.push(`--${boundary}--\r\n`);
	return {
		headers: {"content-type": `multipart/form-data; boundary=${boundary}`},
		payload: parts.join("")
	};
}

describe("lanReceiveInbox routes", () => {
	it("POST /enable without storage directory returns 400", async () => {
		const app = await buildApp();
		try {
			const res = await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
			assert.equal(json(res).code, 400);
		} finally {
			await app.close();
		}
	});

	it("upload without password and list shows the file", async () => {
		const app = await buildApp();
		try {
			const settings = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				payload: {storagePath: store}
			});
			assert.equal(json(settings).code, 200);

			const enabled = await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
			assert.equal(json(enabled).code, 200);

			const noNeed = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/login",
				payload: {password: "x"}
			});
			assert.equal(json(noNeed).code, 400);
			assert.equal(json(noNeed).message, "当前不需要密码");

			const status = await app.inject({method: "GET", url: "/localFiles/inbox/status"});
			const statusBody = json(status);
			assert.equal(statusBody.code, 200);
			assert.equal((statusBody.result as {enabled: boolean; hasStorage: boolean; isLocal: boolean}).enabled, true);
			assert.equal((statusBody.result as {hasStorage: boolean}).hasStorage, true);
			assert.equal((statusBody.result as {isLocal: boolean}).isLocal, true);
			assert.equal((statusBody.result as {storagePath: string}).storagePath, path.resolve(store));
			assert.equal("password" in (statusBody.result as object), false);

			const up = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/upload",
				...filePayload("a.txt", "hi")
			});
			assert.equal(json(up).code, 200);

			const listed = await app.inject({method: "GET", url: "/localFiles/inbox/list"});
			const listedBody = json(listed);
			assert.equal(listedBody.code, 200);
			const rows = listedBody.result as {name: string; type: string}[];
			assert.equal(rows.some((r) => r.name === "a.txt" && r.type === "file"), true);
			assert.equal(fs.readFileSync(path.join(store, "a.txt"), "utf8"), "hi");
		} finally {
			await app.close();
		}
	});

	it("GET /inbox/settings echoes saved password", async () => {
		const app = await buildApp();
		try {
			assert.equal(
				json(
					await app.inject({
						method: "POST",
						url: "/localFiles/inbox/settings",
						payload: {storagePath: store, password: "secret"}
					})
				).code,
				200
			);
			const got = json(await app.inject({method: "GET", url: "/localFiles/inbox/settings"}));
			assert.equal(got.code, 200);
			assert.equal((got.result as {password: string; storagePath: string}).password, "secret");
			assert.equal((got.result as {storagePath: string}).storagePath, path.resolve(store));
			const status = json(await app.inject({method: "GET", url: "/localFiles/inbox/status"}));
			assert.equal("password" in (status.result as object), false);
			assert.equal((status.result as {hasPassword: boolean}).hasPassword, true);
		} finally {
			await app.close();
		}
	});

	it("password required: no token 401, wrong login 400, then upload 200", async () => {
		const app = await buildApp();
		try {
			assert.equal(
				json(
					await app.inject({
						method: "POST",
						url: "/localFiles/inbox/settings",
						payload: {storagePath: store, password: "secret"}
					})
				).code,
				200
			);
			assert.equal(json(await app.inject({method: "POST", url: "/localFiles/inbox/enable"})).code, 200);

			const noToken = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/upload",
				...filePayload("b.txt", "x")
			});
			assert.equal(json(noToken).code, 401);

			const wrong = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/login",
				payload: {password: "nope"}
			});
			assert.equal(json(wrong).code, 400);
			assert.equal(json(wrong).message, "密码错误");

			const login = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/login",
				payload: {password: "secret"}
			});
			const loginBody = json(login);
			assert.equal(loginBody.code, 200);
			const token = (loginBody.result as {token: string}).token;
			assert.equal(typeof token, "string");

			const form = filePayload("b.txt", "x");
			const up = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/upload",
				headers: {
					...form.headers,
					authorization: `Bearer ${token}`
				},
				payload: form.payload
			});
			assert.equal(json(up).code, 200);
		} finally {
			await app.close();
		}
	});

	it("disable then login and upload are 403", async () => {
		const app = await buildApp();
		try {
			await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				payload: {storagePath: store, password: "secret"}
			});
			await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
			assert.equal(json(await app.inject({method: "POST", url: "/localFiles/inbox/disable"})).code, 200);

			const login = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/login",
				payload: {password: "secret"}
			});
			assert.equal(json(login).code, 403);

			const up = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/upload",
				...filePayload("c.txt", "z")
			});
			assert.equal(json(up).code, 403);
		} finally {
			await app.close();
		}
	});

	it("old token upload and heartbeat are 401 after disable then enable", async () => {
		const app = await buildApp();
		try {
			await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				payload: {storagePath: store, password: "secret"}
			});
			await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
			const inbox = await import("../src/utils/lanReceiveInbox.js");
			const {token} = inbox.issueInboxToken();

			assert.equal(json(await app.inject({method: "POST", url: "/localFiles/inbox/disable"})).code, 200);
			assert.equal(json(await app.inject({method: "POST", url: "/localFiles/inbox/enable"})).code, 200);

			const form = filePayload("old.txt", "x");
			const up = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/upload",
				headers: {
					...form.headers,
					authorization: `Bearer ${token}`
				},
				payload: form.payload
			});
			assert.equal(json(up).code, 401);

			const hb = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/heartbeat",
				headers: {authorization: `Bearer ${token}`}
			});
			assert.equal(json(hb).code, 401);
		} finally {
			await app.close();
		}
	});

	it("heartbeat with old token after password change is 401", async () => {
		const app = await buildApp();
		try {
			await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				payload: {storagePath: store, password: "secret"}
			});
			await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
			const inbox = await import("../src/utils/lanReceiveInbox.js");
			const {token} = inbox.issueInboxToken();

			await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				payload: {storagePath: store, password: "other"}
			});

			const hb = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/heartbeat",
				headers: {authorization: `Bearer ${token}`}
			});
			assert.equal(json(hb).code, 401);
		} finally {
			await app.close();
		}
	});

	it("heartbeat with valid token returns 200 and expiresAt", async () => {
		const app = await buildApp();
		try {
			await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				payload: {storagePath: store, password: "secret"}
			});
			await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
			const inbox = await import("../src/utils/lanReceiveInbox.js");
			const issued = inbox.issueInboxToken();

			const hb = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/heartbeat",
				headers: {authorization: `Bearer ${issued.token}`}
			});
			const body = json(hb);
			assert.equal(body.code, 200);
			assert.equal(typeof (body.result as {expiresAt: number}).expiresAt, "number");
		} finally {
			await app.close();
		}
	});

	it("remote reveal is 403; download serves file", async () => {
		const app = await buildApp();
		try {
			await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				payload: {storagePath: store}
			});
			await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
			fs.writeFileSync(path.join(store, "a.txt"), "hi");

			const remote = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/reveal",
				remoteAddress: "8.8.8.8",
				payload: {}
			});
			assert.equal(json(remote).code, 403);

			const dl = await app.inject({
				method: "GET",
				url: "/localFiles/inbox/download/" + encodeURIComponent("a.txt")
			});
			assert.equal(dl.statusCode, 200);
			assert.equal(dl.body, "hi");
		} finally {
			await app.close();
		}
	});

	it("proxied lan client is not treated as local", async () => {
		const app = await buildApp();
		try {
			const res = await app.inject({
				method: "GET",
				url: "/localFiles/inbox/status",
				remoteAddress: "127.0.0.1",
				headers: {"x-forwarded-for": "192.0.2.8"}
			});
			assert.equal((json(res).result as {isLocal: boolean}).isLocal, false);
		} finally {
			await app.close();
		}
	});

	it("lan client can read inbox settings password but cannot save", async () => {
		const app = await buildApp();
		try {
			assert.equal(
				json(
					await app.inject({
						method: "POST",
						url: "/localFiles/inbox/settings",
						payload: {storagePath: store, password: "secret"}
					})
				).code,
				200
			);
			const got = json(
				await app.inject({
					method: "GET",
					url: "/localFiles/inbox/settings",
					remoteAddress: "192.0.2.8"
				})
			);
			assert.equal(got.code, 200);
			assert.equal((got.result as {password: string}).password, "secret");

			const save = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				remoteAddress: "192.0.2.8",
				payload: {storagePath: store, password: "other"}
			});
			assert.equal(json(save).code, 403);
			assert.equal(
				(
					json(await app.inject({method: "GET", url: "/localFiles/inbox/settings"}))
						.result as {password: string}
				).password,
				"secret"
			);
		} finally {
			await app.close();
		}
	});

	it("lan client cannot change inbox settings or toggle receive", async () => {
		const app = await buildApp();
		try {
			const settings = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				remoteAddress: "192.0.2.8",
				payload: {storagePath: store}
			});
			assert.equal(json(settings).code, 403);

			const enable = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/enable",
				remoteAddress: "192.0.2.8"
			});
			assert.equal(json(enable).code, 403);
		} finally {
			await app.close();
		}
	});

	it("spoofed loopback header from lan is not trusted", async () => {
		const app = await buildApp();
		try {
			const res = await app.inject({
				method: "GET",
				url: "/localFiles/inbox/status",
				remoteAddress: "192.0.2.8",
				headers: {"x-forwarded-for": "127.0.0.1"}
			});
			assert.equal((json(res).result as {isLocal: boolean}).isLocal, false);
		} finally {
			await app.close();
		}
	});

	it("local delete removes file; remote delete is 403", async () => {
		const app = await buildApp();
		try {
			await app.inject({
				method: "POST",
				url: "/localFiles/inbox/settings",
				payload: {storagePath: store}
			});
			await app.inject({method: "POST", url: "/localFiles/inbox/enable"});
			fs.writeFileSync(path.join(store, "a.txt"), "hi");
			fs.mkdirSync(path.join(store, "d"));
			fs.writeFileSync(path.join(store, "d", "inner.txt"), "y");

			const remote = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/delete",
				remoteAddress: "8.8.8.8",
				payload: {name: "a.txt"}
			});
			assert.equal(json(remote).code, 403);
			assert.equal(fs.existsSync(path.join(store, "a.txt")), true);

			const local = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/delete",
				payload: {name: "a.txt"}
			});
			assert.equal(json(local).code, 200);
			assert.equal(fs.existsSync(path.join(store, "a.txt")), false);

			const dirDel = await app.inject({
				method: "POST",
				url: "/localFiles/inbox/delete",
				payload: {name: "d"}
			});
			assert.equal(json(dirDel).code, 200);
			assert.equal(fs.existsSync(path.join(store, "d")), false);
		} finally {
			await app.close();
		}
	});
});
