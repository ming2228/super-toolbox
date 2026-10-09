import {it} from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import fs from "node:fs";
import type {StaticSiteStorage} from "../src/utils/cosStaticSite.js";
import COS from "cos-nodejs-sdk-v5";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const routes = await import("../src/routes/cosStaticSite.js").catch(() => null);

it("cancels a real SDK upload while waiting for COS to reply after receiving the file", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cos-cancel-test-"));
	const filePath = path.join(dir, "0.html");
	fs.writeFileSync(filePath, "hello");
	let received!: () => void;
	const ready = new Promise<void>(resolve => {received = resolve;});
	const server = http.createServer(request => {request.resume(); request.on("end", received);});
	try {
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as {port: number}).port;
		const cos = new COS({SecretId: "test", SecretKey: "test", Domain: `127.0.0.1:${port}`, Protocol: "http:", KeepAlive: false, ConfCwd: dir, Timeout: 2000});
		const controller = new AbortController();
		const upload = routes!.createCosStaticSiteStorage(cos, plan).upload({path: "index.html", filePath}, "html/site/index.html", {}, controller.signal);
		await ready;
		controller.abort();
		let timer!: ReturnType<typeof setTimeout>;
		try {
			await assert.rejects(Promise.race([upload, new Promise((_, reject) => {timer = setTimeout(() => reject(new Error("cancel stalled")), 500);})]), /上传已取消/);
		} finally {clearTimeout(timer);}
	} finally {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		fs.rmSync(dir, {recursive: true, force: true});
	}
});

function payload(plan: unknown, bodies: string[] = ["new html", "new js"]) {
	const boundary = "----static-site-test";
	const parts = [`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(plan)}\r\n`];
	for (const [i, body] of bodies.entries()) parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file-${i}"; filename="ignored.txt"\r\nContent-Type: text/plain\r\n\r\n${body}\r\n`);
	parts.push(`--${boundary}--\r\n`);
	return {headers: {"content-type": `multipart/form-data; boundary=${boundary}`}, payload: parts.join("")};
}
const plan = {
	connectionId: "c", Bucket: "bucket-125", Region: "ap-guangzhou", Prefix: "html/site/", cleanup: true,
	headers: {"Cache-Control": "no-cache", "Content-Disposition": "inline"},
	files: [{path: "index.html", size: 8}, {path: "assets/a.js", size: 6, headers: {"Cache-Control": "max-age=60"}}]
};

it("rejects an incomplete multipart boundary and releases the upload directory", async () => {
	const f = await build();
	const incomplete = payload({...plan, files: [{path: "index.html", size: 8}]}, ["new html"]);
	incomplete.payload = incomplete.payload.replace("------static-site-test--\r\n", "");
	let timer: ReturnType<typeof setTimeout>;
	const res = await Promise.race([
		f.app.inject({method: "POST", url: "/tencentCos/staticSite/upload", ...incomplete}),
		new Promise<undefined>(resolve => {timer = setTimeout(() => resolve(undefined), 500);})
	]);
	clearTimeout(timer!);
	assert.ok(res, "incomplete multipart requests must reject rather than hold the directory lock");
	assert.notEqual(res.json().code, 200);
	assert.equal(f.listCount(), 0);
	const retry = await f.app.inject({method: "POST", url: "/tencentCos/staticSite/upload", ...payload(plan)});
	assert.equal(retry.json().code, 200);
	await f.app.close();
});

async function build() {
	assert.ok(routes, "independent static-site routes are registered");
	const objects = new Map([["html/site/assets/old.js", "old"], ["html/other/keep.js", "keep"]]);
	const paths: string[] = [];
	const headers: Record<string, Record<string, string>> = {};
	let listCount = 0;
	const storage: StaticSiteStorage = {
		async list(prefix) {listCount++; return {keys: [...objects.keys()].filter(k => k.startsWith(prefix))};},
		async upload(file, key, value) {paths.push(file.filePath); objects.set(key, fs.readFileSync(file.filePath, "utf8")); headers[key] = value;},
		async remove(keys) {for (const key of keys) objects.delete(key); return [];}
	};
	const app = Fastify();
	await app.register(multipart);
	await app.register(routes.cosStaticSiteRoutes, {prefix: "/tencentCos/staticSite", createStorage: () => storage});
	return {app, objects, paths, headers, listCount: () => listCount};
}

it("uploads an intact folder with headers and cleans staged files", async () => {
	const f = await build();
	try {
		const res = await f.app.inject({method: "POST", url: "/tencentCos/staticSite/upload", ...payload(plan)});
		assert.equal(res.json().code, 200);
		assert.equal(res.json().result.uploadSuccess, true);
		assert.equal(f.objects.get("html/site/index.html"), "new html");
		assert.equal(f.objects.get("html/site/assets/a.js"), "new js");
		assert.equal(f.objects.has("html/site/assets/old.js"), false);
		assert.equal(f.objects.get("html/other/keep.js"), "keep");
		assert.equal(f.headers["html/site/assets/a.js"]["Cache-Control"], "max-age=60");
		assert.equal(f.headers["html/site/index.html"]["Content-Type"], undefined);
		assert.ok(f.paths.every(p => !fs.existsSync(p)));
		assert.ok(f.paths.some(p => p.endsWith(".html")));
	} finally {await f.app.close();}
});

it("rejects missing files before listing or modifying any COS object", async () => {
	const f = await build();
	try {
		const res = await f.app.inject({method: "POST", url: "/tencentCos/staticSite/upload", ...payload(plan, ["new html"])});
		assert.equal(res.json().code, 400);
		assert.equal(f.listCount(), 0);
		assert.equal(f.objects.get("html/site/assets/old.js"), "old");
	} finally {await f.app.close();}
});

it("rejects mismatched file sizes before uploading", async () => {
	const f = await build();
	try {
		const res = await f.app.inject({method: "POST", url: "/tencentCos/staticSite/upload", ...payload(plan, ["truncated", "new js"])});
		assert.equal(res.json().code, 400);
		assert.equal(f.listCount(), 0);
		assert.equal(f.paths.length, 0);
	} finally {await f.app.close();}
});

it("the real SDK sends an inferred HTML Content-Type when no custom type is set", async () => {
	assert.ok(routes, "static site routes are implemented");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cos-mime-test-"));
	const filePath = path.join(dir, "0.html");
	fs.writeFileSync(filePath, "<h1>hello</h1>");
	let mime = "";
	const server = http.createServer((request, response) => {
		const url = new URL(request.url!, "http://localhost");
		if (request.method === "POST" && url.searchParams.has("uploads") || request.method === "PUT" && !url.search) mime = String(request.headers["content-type"] || "");
		request.resume();
		response.writeHead(200, {etag: '"test"'});
		if (request.method === "GET" && url.searchParams.has("uploads")) response.end("<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>");
		else if (request.method === "POST" && url.searchParams.has("uploads")) response.end("<InitiateMultipartUploadResult><Bucket>bucket-125</Bucket><Key>html/site/index.html</Key><UploadId>test</UploadId></InitiateMultipartUploadResult>");
		else if (request.method === "POST") response.end('<CompleteMultipartUploadResult><ETag>test</ETag><Location>localhost/index.html</Location></CompleteMultipartUploadResult>');
		else response.end();
	});
	try {
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as {port: number};
		const cos = new COS({SecretId: "test", SecretKey: "test", Domain: `127.0.0.1:${address.port}`, Protocol: "http:", KeepAlive: false, ConfCwd: dir, Timeout: 2000});
		const storage = routes.createCosStaticSiteStorage(cos, plan);
		await storage.upload({path: "index.html", filePath}, "html/site/index.html", {"Cache-Control": "no-cache"});
		assert.match(mime, /^text\/html/);
	} finally {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		fs.rmSync(dir, {recursive: true, force: true});
	}
});
