import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vault-svc-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	const {clearVaultSession, resetUnlockFailures} = await import("../src/utils/vaultSession.js");
	closeVaultDb();
	clearVaultSession();
	resetUnlockFailures();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("vaultService", () => {
	it("setUserKey then unlock round-trip; wrong key increments failCount", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(svc.getVaultStatus().userKeyEnabled, true);
		assert.equal(svc.getVaultStatus().unlocked, true);
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		clearVaultSession();
		assert.equal(svc.getVaultStatus().unlocked, false);
		assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}), /不正确/);
		assert.equal(svc.getVaultStatus().failCount, 1);
		svc.unlockUserKey({key: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(svc.getVaultStatus().unlocked, true);
		assert.equal(svc.getVaultStatus().failCount, 0);
	});

	it("reencrypts business cipher on setUserKey and resetToDefault", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {getDeviceKeyMaterial} = await import("../src/utils/deviceKey.js");
		const {vaultDecrypt} = await import("../src/utils/vaultCrypto.js");
		const {getCipher, CIPHER_ID_CANARY} = await import("../src/utils/vaultDb.js");
		ensureVaultDb();
		svc.putCipherPlain("demo1", JSON.stringify({password: "p@ss"}));
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 1, idleUnit: "hours"});
		assert.equal(svc.getCipherPlain("demo1"), JSON.stringify({password: "p@ss"}));
		assert.ok(getCipher(CIPHER_ID_CANARY));
		svc.resetToDefaultKey({oldKey: "secret1"});
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
		assert.equal(getCipher(CIPHER_ID_CANARY), null);
		const enc = getCipher("demo1")!;
		assert.equal(vaultDecrypt(enc, getDeviceKeyMaterial()), JSON.stringify({password: "p@ss"}));
	});

	it("setUserKey twice fails with guard message", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.throws(
			() =>
				svc.setUserKey({
					key: "secret2",
					confirmKey: "secret2",
					idleTimeout: 30,
					idleUnit: "minutes",
				}),
			(err: Error) => {
				assert.match(err.message, /已设置用户密钥，请使用修改密钥/);
				assert.equal((err as {statusCode?: number}).statusCode, 400);
				return true;
			}
		);
	});

	it("verifyUserKey checks key without session or failCount side effects", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession, setVaultSession} = await import("../src/utils/vaultSession.js");
		ensureVaultDb();
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 2, idleUnit: "hours"});
		clearVaultSession();
		assert.throws(() => svc.verifyUserKey("bad"), /不正确/);
		assert.equal(svc.getVaultStatus().failCount, 0);
		assert.equal(svc.getVaultStatus().unlocked, false);
		svc.verifyUserKey("secret1");
		assert.equal(svc.getVaultStatus().failCount, 0);
		assert.equal(svc.getVaultStatus().unlocked, false);
		setVaultSession("secret1", 2 * 3_600_000);
		assert.equal(svc.getVaultStatus().unlocked, true);
		assert.throws(() => svc.verifyUserKey("bad"), /不正确/);
		assert.equal(svc.getVaultStatus().failCount, 0);
		assert.equal(svc.getVaultStatus().unlocked, true);
	});

	it("wipeResetAfterFailures only after 3 fails and clears ciphers", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		ensureVaultDb();
		svc.putCipherPlain("demo1", "x");
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
		assert.throws(() => svc.getCipherPlain("demo1"));
	});
});
