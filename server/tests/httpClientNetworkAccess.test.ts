import assert from "node:assert/strict";
import {test} from "node:test";
import Fastify from "fastify";
import {
	checkHttpDestination, createHttpClientAccessResolver, HttpLoopbackDenied, lookupWithoutLoopback
} from "../src/utils/httpClientNetworkAccess.js";

test("uses direct clients and only accepts forwarded addresses from configured proxies", async (t) => {
	const app = Fastify();
	t.after(() => app.close());
	const resolve = createHttpClientAccessResolver("127.0.0.1,10.0.0.5");
	app.get("/", async request => resolve(request));

	const access = async (remoteAddress: string, forwarded?: string) => {
		const headers = forwarded ? {"x-forwarded-for": forwarded} : {};
		return (await app.inject({url: "/", remoteAddress, headers})).body;
	};
	assert.equal(await access("192.168.1.20"), "allow-loopback");
	assert.equal(await access("::ffff:192.168.1.20"), "allow-loopback");
	assert.equal(await access("fd00::5"), "allow-loopback");
	assert.equal(await access("198.51.100.7", "192.168.1.20"), "deny-loopback");
	assert.equal(await access("10.0.0.5", "192.168.1.20"), "allow-loopback");
	assert.equal(await access("127.0.0.1", "192.168.1.20, 198.51.100.7, 10.0.0.5"), "deny-loopback");
	assert.equal(await access("127.0.0.1"), "deny-loopback");
	assert.equal(await access("127.0.0.1", "unknown, 10.0.0.5"), "deny-loopback");
});

test("blocks loopback URL forms only for restricted execution", () => {
	for (const host of ["localhost.", "127.0.0.0", "127.15.0.1", "[::1]", "[::ffff:7f00:1]", "0.0.0.0", "[::]"]) {
		const url = new URL(`http://${host}/`);
		assert.throws(() => checkHttpDestination(url, "deny-loopback"), HttpLoopbackDenied);
		assert.doesNotThrow(() => checkHttpDestination(url, "allow-loopback"));
	}
	for (const host of ["192.168.1.20", "10.0.0.5", "[fd00::5]", "198.51.100.7", "example.invalid"]) {
		assert.doesNotThrow(() => checkHttpDestination(new URL(`https://${host}/`), "deny-loopback"));
	}
});

test("prevents Node's connection lookup from returning loopback addresses", async () => {
	await new Promise<void>(resolve => {
		lookupWithoutLoopback("localhost", {all: true}, error => {
			assert.ok(error instanceof HttpLoopbackDenied, String(error));
			resolve();
		});
	});
});
