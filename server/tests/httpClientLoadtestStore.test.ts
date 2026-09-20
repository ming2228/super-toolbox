import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-lt-store-"));
	process.env.SQLITE_DIR = tmp;
});
afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("httpClientLoadtestStore", () => {
	it("creates a loadtest, round-trips steps, cascades delete", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const lt = await import("../src/utils/httpClientLoadtestStore.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "ping",
			method: "GET",
			url: "http://127.0.0.1/ping"
		});
		const created = lt.createLoadtest({name: "压测配置"});
		assert.equal(created.name, "压测配置");
		assert.equal(created.vuTarget, 10);
		assert.equal(created.rampSeconds, 0);
		assert.equal(created.durationSeconds, 30);
		assert.equal(created.maxRequests, null);
		assert.deepEqual(created.steps, []);

		const saved = lt.updateLoadtest(created.id, {
			name: "login flow",
			vuTarget: 20,
			rampSeconds: 5,
			durationSeconds: 0,
			maxRequests: 1000,
			steps: [
				{
					kind: "ref",
					requestId: req.id,
					caseId: null,
					sortOrder: 0,
					preOps: [],
					preRun: [],
					assertions: []
				},
				{
					kind: "manual",
					requestId: null,
					caseId: null,
					sortOrder: 1,
					name: "hand",
					method: "POST",
					url: "http://127.0.0.1/x",
					path: [],
					query: [],
					headers: [],
					formItems: [],
					bodyMode: "json",
					bodyText: "{}",
					authMode: "none",
					auth: {},
					timeoutMs: 30000,
					preOps: [{id: "op1", type: "wait", ms: 1}],
					preRun: [
						{
							key: "step:op1",
							source: "step",
							sourceId: "op1",
							opIndex: 0,
							enabled: true,
							frequency: "once-vu"
						}
					],
					postOps: [{id: "post1", type: "print", message: "after"}],
					postRun: [
						{
							key: "step:post1:0",
							source: "step",
							sourceId: "post1",
							opIndex: 0,
							enabled: true,
							frequency: "every-iter"
						}
					],
					assertions: []
				}
			]
		});
		assert.equal(saved.durationSeconds, null);
		assert.equal(saved.maxRequests, 1000);
		assert.equal(saved.steps.length, 2);
		assert.equal(saved.steps[0]!.requestId, req.id);
		assert.equal(saved.steps[1]!.preOps[0]!.id, "op1");
		assert.equal(saved.steps[1]!.postOps[0]!.type, "print");
		assert.equal(saved.steps[1]!.postRun[0]!.sourceId, "post1");

		s.deleteRequest(req.id);
		const afterDel = lt.getLoadtest(created.id);
		assert.equal(afterDel.steps[0]!.requestId, req.id);

		lt.insertReport({
			loadtestId: created.id,
			status: "finished",
			environmentName: "dev",
			configSnapshot: saved,
			summary: {completed: 1},
			series: [],
			samples: []
		});
		assert.equal(lt.listReports(created.id).length, 1);
		lt.deleteLoadtest(created.id);
		assert.equal(lt.listLoadtests().length, 0);
		assert.equal(lt.listReports(created.id).length, 0);
	});
});
