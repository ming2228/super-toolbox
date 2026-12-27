import {test} from "node:test";
import assert from "node:assert/strict";
import type {DataNode} from "antd/es/tree";
import {emptySelection, isRedisKeySelected, selectionChecks, toggleSelection} from "./redisSelection.ts";
import {folderNodeKey, parseFolderNodeKey, scanNodesToDataNodes} from "./redisTreeUi.ts";

const folder = (key: string, ...children: DataNode[]): DataNode => ({key:"folder:" + key, children});
const leaf = (key: string): DataNode => ({key:"leaf:" + key, isLeaf:true});

test("an unopened folder selects later pages without enumerating or selecting load-more controls", () => {
	const selection = toggleSelection(emptySelection(), "folder:shop", true, ":");
	assert.deepEqual(selection, {folders:[{path:["shop"], selected:true}], keys:[]});
	assert.deepEqual(selectionChecks(selection, [folder("shop")], ":"), {checked:["folder:shop"], halfChecked:[]});
	const children = scanNodesToDataNodes([{type:"folder", name:"geo"}], ["shop"], {
		hasMore:true, loadMoreKey:"load-more:folder:shop"
	});
	children.push(leaf("shop:42"));
	const tree = [folder("shop", ...children), folder("shop_backup"), leaf("shop")];
	assert.deepEqual(selectionChecks(selection, tree, ":"), {
		checked:["folder:shop", "folder:shop/geo", "leaf:shop:42"], halfChecked:[]
	});
	assert.equal(isRedisKeySelected(selection, "shop:geo:not-loaded", ":"), true);
	assert.equal(isRedisKeySelected(selection, "shop_backup:1", ":"), false);
	assert.equal(isRedisKeySelected(selection, "shop", ":"), false);
	assert.equal(toggleSelection(selection, "load-more:root", true, ":"), selection);
});

test("nested exclusions and exact overrides survive unloading, then disappear when the parent is selected again", () => {
	const root = toggleSelection(emptySelection(), "folder:a", true, ":");
	let s = toggleSelection(root, "folder:a/b", false, ":");
	s = toggleSelection(s, "folder:a/b/c", true, ":");
	s = toggleSelection(s, "leaf:a:b:c:1", false, ":");
	s = toggleSelection(s, "leaf:a:b:1", true, ":");
	const tree = [folder("a", leaf("a:b"), folder("a/b", leaf("a:b:1"), leaf("a:b:2"),
		folder("a/b/c", leaf("a:b:c:1"), leaf("a:b:c:2"))))];
	assert.deepEqual(selectionChecks(s, tree, ":"), {
		checked:["leaf:a:b", "leaf:a:b:1", "leaf:a:b:c:2"], halfChecked:["folder:a","folder:a/b","folder:a/b/c"]
	});
	assert.deepEqual(selectionChecks(s, [folder("a")], ":"), {checked:[],halfChecked:["folder:a"]});
	assert.equal(isRedisKeySelected(s, "a:b", ":"), true);
	assert.equal(isRedisKeySelected(s, "a:b:other", ":"), false);
	assert.equal(isRedisKeySelected(s, "a:b:c:other", ":"), true);
	assert.equal(isRedisKeySelected(s, "a:b:c:1", ":"), false);
	assert.deepEqual(toggleSelection(s, "folder:a/b", true, ":"), root);
	assert.deepEqual(toggleSelection(s, "folder:a", false, ":"), emptySelection());
});

test("custom delimiters preserve independent same-name keys and folders", () => {
	let s = toggleSelection(emptySelection(), "leaf:foo", true, "::");
	s = toggleSelection(s, "folder:foo", true, "::");
	s = toggleSelection(s, "leaf:foo::one", false, "::");
	assert.equal(isRedisKeySelected(s, "foo::two", "::"), true);
	assert.equal(isRedisKeySelected(s, "foo:two", "::"), false);
	assert.deepEqual(selectionChecks(s, [leaf("foo"), folder("foo", leaf("foo::one"), leaf("foo::two"))], "::"),
		{checked:["leaf:foo","leaf:foo::two"], halfChecked:["folder:foo"]});
	s = toggleSelection(s, "leaf:foo::one", true, "::");
	assert.deepEqual(s.keys, [{key:"foo", selected:true}]);
	assert.deepEqual(toggleSelection(s, "folder:foo", false, "::"), {folders:[],keys:[{key:"foo", selected:true}]});
});

test("literal slashes and percent encodings do not select another folder", () => {
	const one = folderNodeKey([], "a/b");
	const two = folderNodeKey(["a"], "b");
	const literal = folderNodeKey([], "a%2Fb");
	assert.equal(new Set([one,two,literal]).size, 3);
	assert.deepEqual(parseFolderNodeKey(folderNodeKey(["a/b","%2F"],"c/d")), {prefixPath:["a/b","%2F"],name:"c/d"});
	const s = toggleSelection(emptySelection(), one, true, ":");
	assert.equal(isRedisKeySelected(s, "a/b:x", ":"), true);
	assert.equal(isRedisKeySelected(s, "a:b:x", ":"), false);
	assert.equal(isRedisKeySelected(s, "a%2Fb:x", ":"), false);
});
