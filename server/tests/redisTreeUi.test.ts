import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {DataNode} from "antd/es/tree";
import {
	collectLeafRedisKeysFromChecked,
	getExpandedDescendantFolderKeys,
	isDescendantFolderNodeKey,
	isFolderEmptyAfterRefresh,
	isLeafTreeKey,
	pruneExpandedKeysAfterSubtreeReload,
	removeLeafKeysFromTree,
	scanNodesToDataNodes,
	sortFolderNodeKeysByDepth,
	collectLoadedDescendantLeafKeys
} from "../../client/src/utils/redisTreeUi.ts";

describe("isDescendantFolderNodeKey", () => {
	it("matches nested folder under ancestor", () => {
		assert.equal(
			isDescendantFolderNodeKey("folder:shop", "folder:shop/geo"),
			true
		);
		assert.equal(
			isDescendantFolderNodeKey("folder:shop", "folder:shop/geo/cache"),
			true
		);
	});

	it("rejects self and unrelated prefixes", () => {
		assert.equal(isDescendantFolderNodeKey("folder:shop", "folder:shop"), false);
		assert.equal(isDescendantFolderNodeKey("folder:shop", "folder:shop_backup"), false);
		assert.equal(isDescendantFolderNodeKey("folder:shop", "leaf:shop:k"), false);
	});
});

describe("getExpandedDescendantFolderKeys", () => {
	it("returns expanded descendants sorted by depth", () => {
		const keys = getExpandedDescendantFolderKeys("folder:a", [
			"folder:a/b/c",
			"folder:a/b",
			"folder:x"
		]);
		assert.deepEqual(keys, ["folder:a/b", "folder:a/b/c"]);
	});
});

describe("isFolderEmptyAfterRefresh", () => {
	it("empty when no children", () => {
		const tree: DataNode[] = [{key: "folder:a", isLeaf: false}];
		assert.equal(isFolderEmptyAfterRefresh(tree, "folder:a"), true);
	});

	it("not empty when has leaf", () => {
		const tree: DataNode[] = [
			{
				key: "folder:a",
				isLeaf: false,
				children: [{key: "leaf:a:k1", isLeaf: true}]
			}
		];
		assert.equal(isFolderEmptyAfterRefresh(tree, "folder:a"), false);
	});

	it("empty when only empty subfolder", () => {
		const tree: DataNode[] = [
			{
				key: "folder:a",
				isLeaf: false,
				children: [{key: "folder:a/b", isLeaf: false}]
			}
		];
		assert.equal(isFolderEmptyAfterRefresh(tree, "folder:a"), true);
	});
});

describe("pruneExpandedKeysAfterSubtreeReload", () => {
	it("removes expanded empty folder under refresh root", () => {
		const tree: DataNode[] = [
			{
				key: "folder:root",
				isLeaf: false,
				children: [{key: "folder:root/child", isLeaf: false}]
			}
		];
		const next = pruneExpandedKeysAfterSubtreeReload(
			["folder:root", "folder:root/child"],
			tree,
			"folder:root"
		);
		assert.deepEqual(next, ["folder:root"]);
	});
});

describe("sortFolderNodeKeysByDepth", () => {
	it("sorts shallow paths first", () => {
		assert.deepEqual(
			sortFolderNodeKeysByDepth(["folder:a/b/c", "folder:a", "folder:a/b"]),
			["folder:a", "folder:a/b", "folder:a/b/c"]
		);
	});
});

it("allows checkbox on folders, disables load more", () => {
	const nodes = scanNodesToDataNodes(
		[{type: "folder", name: "u"}, {type: "leaf", key: "u:1", keyType: "string", ttl: -1}],
		[],
		{hasMore: true, loadMoreKey: "load-more:root"}
	);
	assert.equal(nodes[0].disableCheckbox, undefined);
	assert.equal(nodes[1].disableCheckbox, undefined);
	assert.equal(nodes[2].disableCheckbox, true);
	assert.equal(nodes[2].selectable, false);
});

it("removeLeafKeysFromTree drops matching leaves", () => {
	const tree: DataNode[] = [
		{key: "folder:u", children: [{key: "leaf:u:1", isLeaf: true}, {key: "leaf:u:2", isLeaf: true}]}
	];
	const next = removeLeafKeysFromTree(tree, ["u:1"]);
	const kids = next[0].children as DataNode[];
	assert.deepEqual(kids.map((c) => c.key), ["leaf:u:2"]);
});

it("collectLeafRedisKeysFromChecked ignores folders", () => {
	assert.deepEqual(
		collectLeafRedisKeysFromChecked(["leaf:a", "folder:u", "load-more:root"]),
		["a"]
	);
	assert.equal(isLeafTreeKey("leaf:a"), true);
	assert.equal(isLeafTreeKey("folder:u"), false);
});

it("collectLoadedDescendantLeafKeys walks loaded folder children", () => {
	const tree: DataNode[] = [
		{
			key: "folder:u",
			children: [
				{key: "leaf:u:1", isLeaf: true},
				{
					key: "folder:u/a",
					children: [{key: "leaf:u:a:2", isLeaf: true}]
				},
				{key: "load-more:folder:u"}
			]
		}
	];
	assert.deepEqual(collectLoadedDescendantLeafKeys(tree, "folder:u"), ["leaf:u:1", "leaf:u:a:2"]);
	assert.deepEqual(collectLoadedDescendantLeafKeys(tree, "folder:missing"), []);
});
