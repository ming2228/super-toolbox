import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {DataNode} from "antd/es/tree";
import {
	getExpandedDescendantFolderKeys,
	isDescendantFolderNodeKey,
	isFolderEmptyAfterRefresh,
	pruneExpandedKeysAfterSubtreeReload,
	sortFolderNodeKeysByDepth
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
