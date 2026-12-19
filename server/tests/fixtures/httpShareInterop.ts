import assert from "node:assert/strict";
import {readFileSync, writeFileSync} from "node:fs";
import type {ShareInner} from "../../src/utils/dataShareTypes.js";

const [, , mode, filename] = process.argv;
assert.ok(process.env.SQLITE_DIR && process.env.CONFIG_STORE_DIR && filename);
assert.ok(mode === "export" || mode === "verify");

const {ensureVaultDb, closeVaultDb} = await import("../../src/utils/vaultDb.js");
const http = await import("../../src/utils/httpClientStore.js");
const {sealShareInner, openShareInner} = await import("../../src/utils/dataShareEnvelope.js");
const shareKey = "portable-key";

ensureVaultDb();
try {
	assert.deepEqual(http.listCollections(), []);
	if (mode === "export") {
		const {buildShareInner} = await import("../../src/utils/dataShareExport.js");
		const {id} = http.createCollection("Node 合集");
		http.putCollectionVar({collectionId: id, key: "token", value: "fixture-http-secret"});
		http.createRequest({
			collectionId: id, folderId: null, name: "orders", method: "GET", url: "https://example.invalid/orders",
		});
		const envelope = sealShareInner(buildShareInner(["http"]), shareKey);
		writeFileSync(filename, JSON.stringify(envelope), {flag: "wx"});
	} else {
		const {commitShareInner} = await import("../../src/utils/dataShareImport.js");
		const inner = openShareInner(JSON.parse(readFileSync(filename, "utf8")), shareKey) as ShareInner;
		assert.deepEqual(inner.categories, ["http"]);
		commitShareInner(inner, [{kind: "http", sourceId: "workspace", action: "create"}]);
		const collections = http.listCollections();
		assert.deepEqual(collections.map(c => c.name).sort(), ["Node 合集", "Rust 合集"]);
		const node = collections.find(c => c.name === "Node 合集")!;
		assert.equal(http.listCollectionVars(node.id)[0].value, "fixture-http-secret");
		const [order] = http.listRequestSummaries(node.id);
		assert.equal(order.name, "orders");
		assert.equal(http.getLatestSendResponse(order.id, null)?.body, "fixture-http-secret");
	}
} finally {
	closeVaultDb();
}
