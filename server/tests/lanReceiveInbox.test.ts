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
		m.saveInboxSettings({storagePath: store, password: "secret"});
		const a = m.getInboxRecord();
		assert.equal(a.passwordHash.length > 0, true);
		assert.equal(m.verifyInboxPassword("secret"), true);
		m.enableInbox();
		assert.equal(m.getInboxRecord().enabled, true);
		const rev1 = m.getInboxRecord().rev;
		m.saveInboxSettings({storagePath: store, clearPassword: true});
		assert.equal(m.inboxHasPassword(), false);
		assert.equal(m.getInboxRecord().rev, rev1 + 1);
		const rev2 = m.getInboxRecord().rev;
		m.saveInboxSettings({storagePath: store});
		assert.equal(m.getInboxRecord().rev, rev2);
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
