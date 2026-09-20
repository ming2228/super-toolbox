import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	LOADTEST_AUTOSAVE_MS,
	lastSavedKeyAfterPersist,
	loadtestPersistKey,
	shouldAutosave,
	shouldNotifyLoadtestRename
} from "./loadtestPersist.ts";
import type {HttpLoadtestStep} from "../../http/httpClient.ts";

function step(over: Partial<HttpLoadtestStep> = {}): HttpLoadtestStep {
	return {
		id: "s1",
		loadtestId: "lt1",
		sortOrder: 0,
		kind: "manual",
		requestId: null,
		caseId: null,
		name: "手填",
		method: "POST",
		url: "http://127.0.0.1/",
		path: [],
		query: [],
		headers: [],
		formItems: [],
		bodyMode: "json",
		bodyText: "{}",
		authMode: "none",
		auth: {},
		timeoutMs: 30000,
		preOps: [],
		assertions: [],
		preRun: [],
		postOps: [],
		postRun: [],
		...over
	};
}

describe("loadtestPersist", () => {
	it("debounces at 400ms like the request editor", () => {
		assert.equal(LOADTEST_AUTOSAVE_MS, 400);
	});

	it("changes key when body, url, or vuTarget changes", () => {
		const base = {
			name: "压测",
			vuTarget: 10,
			rampSeconds: 0,
			durationSeconds: 30 as number | null,
			maxRequests: null as number | null,
			steps: [step()]
		};
		const a = loadtestPersistKey(base);
		assert.equal(loadtestPersistKey(base), a);
		assert.notEqual(loadtestPersistKey({...base, vuTarget: 20}), a);
		assert.notEqual(
			loadtestPersistKey({...base, steps: [step({bodyText: '{"n":1}'})]}),
			a
		);
		assert.notEqual(loadtestPersistKey({...base, steps: [step({url: "http://x/"})]}), a);
	});

	it("changes key when post ops change", () => {
		const base = {
			name: "压测",
			vuTarget: 10,
			rampSeconds: 0,
			durationSeconds: 30 as number | null,
			maxRequests: null as number | null,
			steps: [step({postOps: [{id: "p", type: "print", message: "a"}]})]
		};
		assert.notEqual(
			loadtestPersistKey(base),
			loadtestPersistKey({
				...base,
				steps: [step({postOps: [{id: "p", type: "print", message: "b"}]})]
			})
		);
	});

	it("does not autosave while loading or when unchanged", () => {
		assert.equal(shouldAutosave({loading: true, lastKey: "a", nextKey: "b"}), false);
		assert.equal(shouldAutosave({loading: false, lastKey: "a", nextKey: "a"}), false);
		assert.equal(shouldAutosave({loading: false, lastKey: "a", nextKey: "b"}), true);
	});

	it("notifies the tree only when the saved name actually changed", () => {
		assert.equal(shouldNotifyLoadtestRename("压测", "压测"), false);
		assert.equal(shouldNotifyLoadtestRename("压测", "压测-2"), true);
	});

	it("keeps local steps in the last-saved key after a silent persist", () => {
		const local = {
			name: "压测",
			vuTarget: 10,
			rampSeconds: 0,
			durationSeconds: 30 as number | null,
			maxRequests: null as number | null,
			steps: [step({bodyText: '{"n":1}'})]
		};
		const server = {
			...local,
			steps: [step({bodyText: '{"n":1,"rewritten":true}'})]
		};
		const silent = lastSavedKeyAfterPersist({silent: true, local, server});
		assert.equal(silent, loadtestPersistKey(local));
		assert.equal(lastSavedKeyAfterPersist({silent: false, local, server}), loadtestPersistKey(server));
		assert.notEqual(silent, loadtestPersistKey(server));
	});
});
