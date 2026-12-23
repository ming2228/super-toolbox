import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	mergeJsonBody,
	mergeKvBySpec,
	mergeSwaggerCollection,
	mergeSwaggerVariables,
	listUnmatchedLocalRequests,
	swaggerRequestKey,
} from "../core/utils/httpClientSwaggerMerge.js";
import type {PortableCollection, PortableRequest} from "../core/utils/httpClientPortable.js";

function req(partial: Partial<PortableRequest> & Pick<PortableRequest, "method" | "url">): PortableRequest {
	return {
		name: partial.name ?? `${partial.method} ${partial.url}`,
		method: partial.method,
		url: partial.url,
		query: partial.query ?? [],
		headers: partial.headers ?? [],
		bodyMode: partial.bodyMode ?? "none",
		bodyText: partial.bodyText ?? "",
		authMode: partial.authMode ?? "none",
		auth: partial.auth ?? {},
		description: partial.description ?? "",
		path: partial.path,
		formItems: partial.formItems,
		native: partial.native,
		bodyParamKeys: partial.bodyParamKeys
	};
}

describe("swaggerRequestKey", () => {
	it("matches method and path ignoring trailing slash and query string", () => {
		assert.equal(
			swaggerRequestKey("get", "{{baseUrl}}/users/?x=1"),
			swaggerRequestKey("GET", "{{baseUrl}}/users")
		);
	});
});

describe("mergeKvBySpec", () => {
	it("keeps existing values, drops removed keys, and adds new spec keys", () => {
		const merged = mergeKvBySpec(
			[
				{key: "q", value: "hello", enabled: true},
				{key: "gone", value: "x", enabled: true}
			],
			[
				{key: "q", value: "", enabled: true},
				{key: "page", value: "1", enabled: true}
			]
		);
		assert.deepEqual(merged, [
			{key: "q", value: "hello", enabled: true},
			{key: "page", value: "1", enabled: true}
		]);
	});

	it("keeps remarks on existing keys", () => {
		const merged = mergeKvBySpec(
			[{key: "q", value: "hello", enabled: true, remark: "搜索词"}],
			[{key: "q", value: "", enabled: true}]
		);
		assert.equal(merged[0].remark, "搜索词");
	});
});

describe("mergeJsonBody", () => {
	it("keeps existing values for spec keys and drops removed fields", () => {
		const merged = mergeJsonBody(
			JSON.stringify({a: "keep", b: "old", extra: 1}),
			JSON.stringify({a: "", b: "", c: 2}),
			["a", "c"]
		);
		assert.deepEqual(JSON.parse(merged), {a: "keep", c: 2});
	});

	it("keeps existing body when spec keys are unknown", () => {
		assert.equal(mergeJsonBody('{"a":1}', "{}", []), '{"a":1}');
	});

	it("clears body when spec has no body", () => {
		assert.equal(mergeJsonBody('{"a":1}', "", null), "");
	});
});

describe("mergeSwaggerVariables", () => {
	it("keeps existing values that reference other variables", () => {
		assert.deepEqual(
			mergeSwaggerVariables(
				[{key: "baseUrl", value: "{{mallBaseUrl}}", isSecret: false}],
				[{key: "baseUrl", value: "http://doc.example", isSecret: false}]
			),
			[{key: "baseUrl", value: "{{mallBaseUrl}}", isSecret: false}]
		);
	});

	it("overwrites concrete existing values with document values", () => {
		assert.deepEqual(
			mergeSwaggerVariables(
				[{key: "baseUrl", value: "http://old.example", isSecret: false}],
				[{key: "baseUrl", value: "http://doc.example", isSecret: false}]
			),
			[{key: "baseUrl", value: "http://doc.example", isSecret: false}]
		);
	});
});

describe("mergeSwaggerCollection", () => {
	it("preserves ops headers assertions and query values on a matched request", () => {
		const existing: PortableCollection = {
			name: "demo",
			headers: [],
			variables: [],
			folders: [],
			requests: [
				req({
					name: "ping",
					method: "GET",
					url: "{{baseUrl}}/ping",
					query: [
						{key: "q", value: "hello"},
						{key: "gone", value: "x"}
					],
					headers: [{key: "X-Token", value: "abc"}],
					native: {
						preOps: [{type: "wait", ms: 10}],
						postOps: [{type: "print", message: "done"}],
						assertions: [{type: "status", op: "eq", value: 200}],
						preScript: "",
						postScript: "",
						skipInheritPre: [],
						skipInheritPost: [],
						skipInheritHeaders: [],
						cases: [
							{
								id: "case-keep-1",
								name: "用例A",
								query: [
									{key: "q", value: "case-q"},
									{key: "gone", value: "case-gone"}
								],
								headers: [{key: "X-Case", value: "1"}],
								bodyMode: "none",
								bodyText: "",
								authMode: "none",
								auth: {},
								preOps: [{type: "wait", ms: 5}],
								postOps: [],
								assertions: [{type: "status", op: "eq", value: 201}],
								preScript: "",
								postScript: ""
							}
						]
					}
				})
			]
		};
		const incoming: PortableCollection = {
			name: "demo",
			headers: [],
			variables: [{key: "baseUrl", value: "http://x", isSecret: false}],
			folders: [],
			requests: [
				req({
					name: "ping v2",
					method: "GET",
					url: "{{baseUrl}}/ping",
					query: [{key: "q", value: ""}, {key: "page", value: ""}]
				})
			]
		};
		const merged = mergeSwaggerCollection(existing, incoming);
		const ping = merged.requests[0]!;
		assert.equal(ping.name, "ping");
		assert.deepEqual(ping.query, [
			{key: "q", value: "hello", enabled: true},
			{key: "page", value: "", enabled: true}
		]);
		assert.deepEqual(ping.headers, [{key: "X-Token", value: "abc"}]);
		assert.deepEqual(ping.native?.preOps, [{type: "wait", ms: 10}]);
		assert.deepEqual(ping.native?.postOps, [{type: "print", message: "done"}]);
		assert.deepEqual(ping.native?.assertions, [{type: "status", op: "eq", value: 200}]);
		const cse = ping.native?.cases[0];
		assert.equal(cse?.id, "case-keep-1");
		assert.equal(cse?.name, "用例A");
		assert.deepEqual(cse?.query, [
			{key: "q", value: "case-q", enabled: true},
			{key: "page", value: "", enabled: true}
		]);
		assert.deepEqual(cse?.headers, [{key: "X-Case", value: "1"}]);
		assert.deepEqual(cse?.preOps, [{type: "wait", ms: 5}]);
		assert.deepEqual(cse?.assertions, [{type: "status", op: "eq", value: 201}]);
	});

	it("preserves path and formItems on a matched request and case", () => {
		const existing: PortableCollection = {
			name: "demo",
			headers: [],
			variables: [],
			folders: [],
			requests: [
				req({
					name: "up",
					method: "POST",
					url: "{{baseUrl}}/oa/{id}",
					path: [
						{key: "id", value: "keep-id", enabled: true},
						{key: "gone", value: "x", enabled: true}
					],
					formItems: [
						{key: "note", value: "hello", enabled: true, kind: "text"},
						{key: "file", value: "should-drop", enabled: false, kind: "file"},
						{key: "old", value: "x", enabled: true, kind: "text"}
					],
					bodyMode: "multipart",
					native: {
						preOps: [],
						postOps: [],
						assertions: [],
						preScript: "",
						postScript: "",
						skipInheritPre: [],
						skipInheritPost: [],
						skipInheritHeaders: [],
						cases: [
							{
								name: "用例A",
								path: [{key: "id", value: "case-id", enabled: true}],
								query: [],
								headers: [],
								formItems: [
									{key: "note", value: "case-note", enabled: true, kind: "text"},
									{key: "file", value: "case-file", enabled: false, kind: "file"}
								],
								bodyMode: "multipart",
								bodyText: "",
								authMode: "none",
								auth: {},
								preOps: [],
								postOps: [],
								assertions: [],
								preScript: "",
								postScript: ""
							}
						]
					}
				})
			]
		};
		const incoming: PortableCollection = {
			name: "demo",
			headers: [],
			variables: [],
			folders: [],
			requests: [
				req({
					name: "up v2",
					method: "POST",
					url: "{{baseUrl}}/oa/{id}",
					path: [
						{key: "id", value: "", enabled: true},
						{key: "slug", value: "", enabled: true}
					],
					formItems: [
						{key: "note", value: "", enabled: true, kind: "text"},
						{key: "file", value: "", enabled: true, kind: "file"},
						{key: "title", value: "new", enabled: true, kind: "text"}
					],
					bodyMode: "multipart"
				})
			]
		};
		const merged = mergeSwaggerCollection(existing, incoming);
		const up = merged.requests[0]!;
		assert.deepEqual(up.path, [
			{key: "id", value: "keep-id", enabled: true},
			{key: "slug", value: "", enabled: true}
		]);
		assert.deepEqual(
			(up.formItems ?? []).map((f) => ({key: f.key, value: f.value, enabled: f.enabled, kind: f.kind})),
			[
				{key: "note", value: "hello", enabled: true, kind: "text"},
				{key: "file", value: "", enabled: false, kind: "file"},
				{key: "title", value: "new", enabled: true, kind: "text"}
			]
		);
		const cse = up.native?.cases[0];
		assert.deepEqual(cse?.path, [
			{key: "id", value: "case-id", enabled: true},
			{key: "slug", value: "", enabled: true}
		]);
		assert.deepEqual(
			(cse?.formItems ?? []).map((f) => ({key: f.key, value: f.value, enabled: f.enabled, kind: f.kind})),
			[
				{key: "note", value: "case-note", enabled: true, kind: "text"},
				{key: "file", value: "", enabled: false, kind: "file"},
				{key: "title", value: "new", enabled: true, kind: "text"}
			]
		);
	});

	it("matches a request that moved folders and keeps unmatched local endpoints", () => {
		const existing: PortableCollection = {
			name: "demo",
			headers: [],
			variables: [],
			folders: [
				{
					name: "old",
					headers: [{key: "X-Folder", value: "keep"}],
					folders: [],
					requests: [
						req({
							method: "GET",
							url: "{{baseUrl}}/ping",
							query: [{key: "q", value: "v"}],
							native: {
								preOps: [{type: "wait", ms: 1}],
								postOps: [],
								assertions: [],
								preScript: "",
								postScript: "",
								skipInheritPre: [],
								skipInheritPost: [],
								skipInheritHeaders: [],
								cases: []
							}
						})
					]
				}
			],
			requests: [req({method: "GET", url: "{{baseUrl}}/gone"})]
		};
		const incoming: PortableCollection = {
			name: "demo",
			headers: [],
			variables: [],
			folders: [
				{
					name: "new",
					headers: [],
					folders: [],
					requests: [req({method: "GET", url: "{{baseUrl}}/ping", query: [{key: "q", value: ""}]})]
				}
			],
			requests: [req({method: "POST", url: "{{baseUrl}}/fresh"})]
		};
		const merged = mergeSwaggerCollection(existing, incoming);
		assert.equal(
			merged.requests.some((r) => r.method === "POST" && r.url.includes("/fresh")),
			true
		);
		assert.equal(
			merged.requests.some((r) => r.method === "GET" && r.url.includes("/gone")),
			true
		);
		assert.equal(merged.folders[0]?.name, "new");
		assert.equal(merged.folders[0]?.requests[0]?.query[0]?.value, "v");
		assert.deepEqual(merged.folders[0]?.requests[0]?.native?.preOps, [{type: "wait", ms: 1}]);
		const pruned = mergeSwaggerCollection(existing, incoming, {keepUnmatchedLocal: false});
		assert.equal(
			pruned.requests.some((r) => r.method === "GET" && r.url.includes("/gone")),
			false
		);
		assert.deepEqual(
			listUnmatchedLocalRequests(existing, incoming).map((r) => r.url),
			["{{baseUrl}}/gone"]
		);
	});
});
