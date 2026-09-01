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
