import {readFileSync} from "node:fs";
import {beforeEach, afterEach} from "node:test";
import {DatabaseSync} from "node:sqlite";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {closeVaultDb} from "../core/utils/vaultDb.js";
import {clearVaultSession, resetUnlockFailures} from "../core/utils/vaultSession.js";

// Run the storage modules through the same JSON host boundary as QuickJS.
// Opaque, key-bound handles stand in for ciphertext. Rust tests cover the cipher.
function storageHost(db: DatabaseSync) {
	const values = new Map<string, {key: string; value: string}>();
	return {
		uuid: randomUUID,
		bytes: Buffer.byteLength,
		mock(id: string, port: number) {
			if (!id || port !== 0) throw Error("Only stopping a collection mock is supported");
			return JSON.stringify({value: null});
		},
		sql(op: "exec" | "get" | "all" | "run", sql: string, params: string) {
			const value = op === "exec" ? db.exec(sql) : db.prepare(sql)[op](...JSON.parse(params));
			return JSON.stringify({value});
		},
		crypto(op: string, value: string, key: string) {
			switch (op) {
				case "hash": return JSON.stringify({value:createHash("sha256").update(value).digest("hex")});
				case "device": return JSON.stringify({value: "test-device"});
				case "random": return JSON.stringify({value: randomBytes(32).toString("base64url")});
				case "encrypt": {
					const handle = randomUUID();
					values.set(handle, {key, value});
					return JSON.stringify({value: handle});
				}
				case "decrypt": {
					const saved = values.get(value);
					if (!saved || saved.key !== key) return JSON.stringify({error: "解密失败"});
					return JSON.stringify({value: saved.value});
				}
				default: throw Error("Unexpected crypto operation: " + op);
			}
		}
	};
}

const loopSchema = readFileSync(new URL("../../src/storage/loop_data.sql", import.meta.url), "utf8");

export function useMemoryStore() {
	let db: DatabaseSync;
	beforeEach(() => {
		db = new DatabaseSync(":memory:");
		db.exec("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; ATTACH DATABASE ':memory:' AS loop_data;");
		db.exec(loopSchema);
		Object.assign(globalThis, {host: storageHost(db)});
	});
	afterEach(() => {
		clearVaultSession();
		resetUnlockFailures();
		closeVaultDb();
		db.close();
		Reflect.deleteProperty(globalThis, "host");
	});
	return () => db;
}
