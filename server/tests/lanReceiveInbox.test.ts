import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;
let store: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-"));
	process.env.CONFIG_STORE_DIR = tmp;
	store = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-store-"));
});

afterEach(() => {
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
	fs.rmSync(store, {recursive: true, force: true});
});

describe("lanReceiveInbox config", () => {
	it("cannot enable without storagePath", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		assert.throws(() => m.enableInbox(), (e: Error & {statusCode?: number}) => e.statusCode === 400);
	});

	it("save settings then enable; clearPassword bumps rev", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		const saved = m.saveInboxSettings({storagePath: store, password: "secret"});
		assert.equal(saved.storagePath, path.resolve(store));
		const a = m.getInboxRecord();
		assert.equal(a.passwordHash.length > 0, true);
		assert.equal(m.verifyInboxPassword("secret"), true);
		const enabled = m.enableInbox();
		assert.equal(m.getInboxRecord().enabled, true);
		assert.equal(enabled.storagePath, path.resolve(store));
		const rev1 = m.getInboxRecord().rev;
		m.saveInboxSettings({storagePath: store, clearPassword: true});
		assert.equal(m.inboxHasPassword(), false);
		assert.equal(m.getInboxRecord().rev, rev1 + 1);
		const rev2 = m.getInboxRecord().rev;
		m.saveInboxSettings({storagePath: store});
		assert.equal(m.getInboxRecord().rev, rev2);
	});

	it("settings echo saved password; same password does not bump rev", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		const saved = m.saveInboxSettings({storagePath: store, password: "secret"});
		assert.equal(saved.hasPassword, true);
		assert.equal("password" in saved, false);
		assert.equal(m.getInboxSettings().password, "secret");
		assert.equal(m.getInboxSettings().storagePath, path.resolve(store));
		const rev1 = m.getInboxRecord().rev;
		m.saveInboxSettings({storagePath: store, password: "secret"});
		assert.equal(m.getInboxRecord().rev, rev1);
		m.saveInboxSettings({storagePath: store, clearPassword: true});
		assert.equal(m.getInboxSettings().password, "");
	});
});

describe("lanReceiveInbox token", () => {
	it("wrong password does not issue; heartbeat renews in last 20m; rev mismatch 401", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		m.saveInboxSettings({storagePath: store, password: "secret"});
		m.enableInbox();
		assert.equal(m.verifyInboxPassword("nope"), false);
		const t0 = 1_000_000;
		const issued = m.issueInboxToken(t0);
		assert.equal(issued.expiresAt, t0 + m.INBOX_TOKEN_TTL_MS);
		const mid = m.heartbeatInboxToken(issued.token, t0 + 10 * 60 * 1000);
		assert.equal(mid.token, undefined);
		const late = m.heartbeatInboxToken(issued.token, t0 + 50 * 60 * 1000);
		assert.equal(typeof late.token, "string");
		assert.equal(late.expiresAt, t0 + 50 * 60 * 1000 + m.INBOX_TOKEN_TTL_MS);
		m.saveInboxSettings({storagePath: store, password: "other"});
		assert.throws(
			() => m.verifyInboxToken(issued.token, t0 + 1000),
			(e: Error & {statusCode?: number}) => e.statusCode === 401
		);
	});

	it("disable bumps rev so leftover tokens fail after re-enable", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		m.saveInboxSettings({storagePath: store, password: "secret"});
		m.enableInbox();
		const issued = m.issueInboxToken();
		const rev1 = m.getInboxRecord().rev;
		m.disableInbox();
		assert.equal(m.getInboxRecord().rev, rev1 + 1);
		m.enableInbox();
		assert.throws(
			() => m.verifyInboxToken(issued.token),
			(e: Error & {statusCode?: number}) => e.statusCode === 401
		);
		assert.throws(
			() => m.heartbeatInboxToken(issued.token),
			(e: Error & {statusCode?: number}) => e.statusCode === 401
		);
	});

	it("login helpers reject when disabled", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		m.saveInboxSettings({storagePath: store, password: "secret"});
		m.disableInbox();
		assert.throws(
			() => m.issueInboxToken(),
			(e: Error & {statusCode?: number}) => e.statusCode === 403
		);
	});
});

describe("lanReceiveInbox paths", () => {
	it("unique name and reject .. in relativePath", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		m.saveInboxSettings({storagePath: store});
		m.enableInbox();
		fs.writeFileSync(path.join(store, "a.txt"), "1");
		assert.equal(m.uniqueFileName(store, "a.txt"), "a (1).txt");
		assert.throws(
			() => m.resolveInboxWriteAbs("x.txt", "../x.txt"),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		const abs = m.resolveInboxWriteAbs("shot.jpg", "vacation/shot.jpg");
		assert.equal(abs.startsWith(path.resolve(store)), true);
		assert.equal(path.basename(path.dirname(abs)), "vacation");
	});

	it("lists only root files and dirs", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		m.saveInboxSettings({storagePath: store});
		m.enableInbox();
		fs.writeFileSync(path.join(store, "f.txt"), "x");
		fs.mkdirSync(path.join(store, "d"));
		fs.writeFileSync(path.join(store, "d", "inner.txt"), "y");
		const rows = m.listInboxRoot();
		assert.equal(rows.some((r) => r.name === "f.txt" && r.type === "file"), true);
		assert.equal(rows.some((r) => r.name === "d" && r.type === "dir"), true);
		assert.equal(rows.some((r) => r.name === "inner.txt"), false);
	});

	it("loopback is local", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		assert.equal(m.isLocalClientIp("127.0.0.1"), true);
		assert.equal(m.isLocalClientIp("::ffff:127.0.0.1"), true);
		assert.equal(m.isLocalClientIp("8.8.8.8"), false);
		assert.equal(m.isLocalClientIp("192.0.2.8"), false);
		assert.equal(m.isLoopbackProxyAddress("127.0.0.1"), true);
		assert.equal(m.isLoopbackProxyAddress("::ffff:127.0.0.1"), true);
		assert.equal(m.isLoopbackProxyAddress("192.0.2.8"), false);
	});

	it("revealInboxAbs opens storage or child dir", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		m.saveInboxSettings({storagePath: store});
		m.enableInbox();
		fs.mkdirSync(path.join(store, "d"));
		assert.equal(m.revealInboxAbs(), path.resolve(store));
		assert.equal(m.revealInboxAbs("d"), path.resolve(store, "d"));
		assert.throws(() => m.revealInboxAbs("missing"), (e: Error & {statusCode?: number}) => (e.statusCode ?? 0) >= 400);
	});

	it("deletes root file and directory; rejects traversal", async () => {
		const m = await import("../src/utils/lanReceiveInbox.js");
		m.saveInboxSettings({storagePath: store});
		m.enableInbox();
		fs.writeFileSync(path.join(store, "f.txt"), "x");
		fs.mkdirSync(path.join(store, "d"));
		fs.writeFileSync(path.join(store, "d", "inner.txt"), "y");
		m.deleteInboxRootChild("f.txt");
		assert.equal(fs.existsSync(path.join(store, "f.txt")), false);
		m.deleteInboxRootChild("d");
		assert.equal(fs.existsSync(path.join(store, "d")), false);
		assert.throws(
			() => m.deleteInboxRootChild(".."),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		assert.throws(
			() => m.deleteInboxRootChild("missing.txt"),
			(e: Error & {statusCode?: number}) => e.statusCode === 404
		);
	});
});
