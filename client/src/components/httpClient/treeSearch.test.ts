import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {DataNode} from "antd/es/tree";
import {
	ALL_COLLECTIONS,
	buildHttpClientTree,
	collectExpandableKeys,
	filterTreeByScope,
	filterTreeNodes,
	keysToRevealSelection,
	mergeExpandedKeys,
	type SearchNode
} from "./treeSearch.ts";

function node(
	key: string,
	title: string,
	searchText: string,
	children: SearchNode[] = []
): SearchNode {
	return {key, title, searchText, children};
}

const sample: SearchNode[] = [
	node("loadtest:root", "压测", "压测", [node("loadtest:lt1", "压测配置", "压测配置")]),
	node("history:root", "历史请求", "历史请求", [
		node("historyItem:h1", "GET /old", "GET /old https://a/old")
	]),
	node("collection:c1", "shop", "shop", [
		node("folder:f1", "订单", "订单", [
			node("request:r1", "GET list", "GET list /orders", [
				node("case:k1", "empty", "empty")
			])
		])
	]),
	node("collection:c2", "mall", "mall", [node("request:r2", "POST create", "POST create /goods")])
];

describe("filterTreeByScope", () => {
	it("keeps the full tree for 全合集", () => {
		const out = filterTreeByScope(sample, ALL_COLLECTIONS);
		assert.equal(out.length, 4);
		assert.equal(out[0]!.key, "loadtest:root");
	});

	it("keeps only the chosen collection", () => {
		const out = filterTreeByScope(sample, "c2");
		assert.deepEqual(
			out.map((n) => n.key),
			["loadtest:root", "collection:c2"]
		);
	});
});

describe("filterTreeNodes", () => {
	it("returns the original tree when the query is blank", () => {
		assert.equal(filterTreeNodes(sample, "  ").length, 4);
	});

	it("keeps ancestors when a nested request matches name or url", () => {
		const byName = filterTreeNodes(sample, "list");
		assert.equal(byName.length, 1);
		assert.equal(byName[0]!.key, "collection:c1");
		const folder = byName[0]!.children![0] as DataNode;
		assert.equal(folder.key, "folder:f1");
		assert.equal(folder.children![0]!.key, "request:r1");

		const byUrl = filterTreeNodes(sample, "/orders");
		assert.equal(byUrl[0]!.children![0]!.children![0]!.key, "request:r1");
	});

	it("keeps all children when a folder name matches", () => {
		const out = filterTreeNodes(sample, "订单");
		const folder = out[0]!.children![0] as DataNode;
		assert.equal(folder.children!.length, 1);
		assert.equal(folder.children![0]!.children!.length, 1);
	});

	it("is case-insensitive", () => {
		assert.equal(filterTreeNodes(sample, "SHOP")[0]!.key, "collection:c1");
	});

	it("matches loadtest config names", () => {
		const out = filterTreeNodes(sample, "压测配置");
		assert.equal(out.length, 1);
		assert.equal(out[0]!.key, "loadtest:root");
		assert.equal(out[0]!.children![0]!.key, "loadtest:lt1");
	});

	it("does not search history requests", () => {
		const byUrl = filterTreeNodes(sample, "/old");
		assert.equal(byUrl.some((n) => String(n.key).startsWith("history:")), false);
		const byTitle = filterTreeNodes(sample, "历史");
		assert.equal(byTitle.some((n) => String(n.key).startsWith("history:")), false);
	});
});

describe("collectExpandableKeys", () => {
	it("returns keys that still have children", () => {
		const keys = collectExpandableKeys(filterTreeNodes(sample, "list"));
		assert.deepEqual(keys.map(String), ["collection:c1", "folder:f1", "request:r1"]);
	});
});

describe("keysToRevealSelection", () => {
	const folders = [
		{id: "outer", parentId: null},
		{id: "inner", parentId: "outer"}
	];

	it("returns empty when nothing is selected", () => {
		assert.deepEqual(
			keysToRevealSelection({
				collectionId: null,
				folderId: null,
				requestId: null,
				caseId: null,
				historyId: null,
				loadtestId: null,
				folders
			}),
			[]
		);
	});

	it("expands loadtest root when a loadtest is selected", () => {
		assert.deepEqual(
			keysToRevealSelection({
				collectionId: "c1",
				folderId: "inner",
				requestId: "r1",
				caseId: null,
				historyId: null,
				loadtestId: "lt1",
				folders
			}).map(String),
			["loadtest:root"]
		);
	});

	it("expands collection and nested folders to reveal a request", () => {
		assert.deepEqual(
			keysToRevealSelection({
				collectionId: "c1",
				folderId: "inner",
				requestId: "r1",
				caseId: null,
				historyId: null,
				loadtestId: null,
				folders
			}).map(String),
			["collection:c1", "folder:outer", "folder:inner", "request:r1"]
		);
	});

	it("expands the selected folder itself", () => {
		assert.deepEqual(
			keysToRevealSelection({
				collectionId: "c1",
				folderId: "inner",
				requestId: null,
				caseId: null,
				historyId: null,
				loadtestId: null,
				folders
			}).map(String),
			["collection:c1", "folder:outer", "folder:inner"]
		);
	});
});

describe("mergeExpandedKeys", () => {
	it("keeps prior expanded keys and appends selection path without duplicates", () => {
		assert.deepEqual(
			mergeExpandedKeys(["collection:c2", "folder:outer"], [
				"collection:c1",
				"folder:outer",
				"folder:inner",
				"request:r1"
			]).map(String),
			["collection:c2", "folder:outer", "collection:c1", "folder:inner", "request:r1"]
		);
	});
});

describe("buildHttpClientTree", () => {
	it("places folders and requests under the matching parent in one pass", () => {
		const nodes = buildHttpClientTree({
			loadtests: [],
			collections: [{id: "c1", name: "shop"}],
			trees: {
				c1: {
					folders: [
						{id: "f1", parentId: null, name: "outer"},
						{id: "f2", parentId: "f1", name: "inner"}
					],
					requests: [
						{id: "r1", folderId: null, name: "root", method: "GET", url: "/root"},
						{
							id: "r2",
							folderId: "f2",
							name: "nested",
							method: "POST",
							url: "/nested",
							cases: [{id: "k1", name: "case-a"}]
						}
					]
				}
			},
			history: [{id: "h1", method: "GET", url: "https://example.com/abcdefghijklmnopqrstuvwxyz"}]
		});
		assert.equal(nodes[0]?.key, "loadtest:root");
		assert.equal(nodes[0]?.title, "压测");
		assert.equal(nodes[1]?.key, "history:root");
		assert.equal(String(nodes[1]?.children?.[0]?.title).startsWith("GET https://example.com/"), true);
		const col = nodes[2];
		assert.equal(col?.key, "collection:c1");
		assert.deepEqual(
			(col?.children ?? []).map((n) => n.key),
			["folder:f1", "request:r1"]
		);
		const inner = col?.children?.[0]?.children?.[0];
		assert.equal(inner?.key, "folder:f2");
		assert.equal(inner?.children?.[0]?.key, "request:r2");
		assert.equal(inner?.children?.[0]?.children?.[0]?.key, "case:k1");
	});

	it("maps loadtest entries as leaf nodes under 压测", () => {
		const nodes = buildHttpClientTree({
			loadtests: [{id: "lt1", name: "压测配置"}],
			collections: [],
			trees: {},
			history: []
		});
		assert.equal(nodes[0]?.key, "loadtest:root");
		assert.equal(nodes[0]?.children?.[0]?.key, "loadtest:lt1");
		assert.equal(nodes[0]?.children?.[0]?.title, "压测配置");
		assert.equal(nodes[0]?.children?.[0]?.isLeaf, true);
	});
});
