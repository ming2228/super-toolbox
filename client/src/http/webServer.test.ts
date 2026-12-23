import assert from "node:assert/strict";
import {it} from "node:test";
import {normalizeServer, defaultServer, isLocalWebService, webAccessLink} from "./webServer.ts";

it("requires both the Web page and the selected service to be local", () => {
	assert(isLocalWebService("localhost", ""));
	assert(isLocalWebService("[::1]", "http://127.0.0.1:47864"));
	assert(!isLocalWebService("192.168.1.25", ""));
	assert(!isLocalWebService("tools.example.com", "http://localhost:47864"));
	assert(!isLocalWebService("127.0.0.1", "http://192.168.1.25:47864"));
	assert(!isLocalWebService("localhost", "https://localhost.example.com"));
});

it("uses explicit parameters before the optional deployment origin", () => {
	const builtIn = "https://tools.test/";
	assert.equal(defaultServer("?server=http%3A%2F%2Flocalhost%3A47864", builtIn), "http://localhost:47864");
	assert.equal(defaultServer("?server=", builtIn), "");
	assert.equal(defaultServer("?server=bad", builtIn), "");
	assert.equal(defaultServer("", builtIn), "https://tools.test");
	assert.equal(defaultServer("", "bad"), "");
	assert.equal(defaultServer(""), "");
});

it("accepts only well-formed HTTP(S) origins", () => {
	assert.equal(normalizeServer("https://EXAMPLE.test:443/"), "https://example.test");
	assert.equal(normalizeServer("http://[::1]:47864"), "http://[::1]:47864");
	assert.equal(normalizeServer("http://127.0.0.1:47864"), "http://127.0.0.1:47864");
	for (const input of ["//host", "ftp://host", "https://foo:bar@host", "https://host:0", "http://host:65536",
		"https://host/path", "http://a?x=y", "http://a#hash", "http://127.1", "http://256.1.2.3",
		"http://host\n", "https://host\\bad", "https://bad..host", "https://-bad"]) {
		assert.equal(normalizeServer(input), "", input);
	}
});

it("copies each listener's own origin and port into the login address", () => {
	for (const [input, address, label, desktop] of [
		["http://localhost:49123", "http://127.0.0.1:49123", "本机访问", true],
		["http://127.0.0.1:47865", "http://127.0.0.1:47865", "本机访问", true],
		["http://172.16.88.58:47865", "http://172.16.88.58:47865", "局域网访问", true],
		["https://tools.example.com", "https://tools.example.com", "Web 访问", false],
	] as const) {
		const link = webAccessLink(input, desktop);
		assert.equal(link.address, address);
		assert.equal(link.label, label);
		assert.equal(link.href, address + "/?server=" + encodeURIComponent(address));
		assert.equal(defaultServer(new URL(link.href).search), address);
	}
});
