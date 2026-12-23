import assert from "node:assert/strict";
import {it} from "node:test";
import {groupFiles, locateFile, packageNodes, readPackage} from "./sourceBrowserModel.ts";

const dir = (path: string) => ({path, name: path.split("/").at(-1)!, directory: true});
const file = (path: string) => ({...dir(path), directory: false});
const entries = new Map([
	["", [dir("org"), dir("other")]],
	["org", [dir("org/app")]],
	["org/app", [dir("org/app/one"), dir("org/app/oneMore"), file("org/app/Test.java")]],
	["org/app/oneMore", [file("org/app/oneMore/Test.java")]],
]);

it("compresses only single-directory levels and preserves the lazy key", async () => {
	const cache = new Map([["", entries.get("")!]]);
	assert.equal(packageNodes(cache)[0].title, "org");
	const read = async (path: string) => {
		cache.set(path, entries.get(path)!);
		return entries.get(path)!;
	};
	await readPackage("org", read);
	const node = packageNodes(cache)[0];
	assert.equal(node.key, "org");
	assert.equal(node.title, "org.app");
	assert.deepEqual(node.children?.map(n => n.title), ["one", "oneMore", "Test.java"]);
	assert.deepEqual([...cache.keys()], ["", "org", "org/app"]);
});

it("locates the file through compressed packages without reading sibling folders", async () => {
	const calls: string[] = [];
	const read = async (path: string) => {
		calls.push(path);
		return entries.get(path)!;
	};
	assert.deepEqual(await locateFile("org/app/oneMore/Test.java", read), ["org", "org/app/oneMore"]);
	assert.deepEqual(calls, ["", "org", "org/app", "org/app/oneMore"]);
	await assert.rejects(locateFile("org/app/Gone.java", read), /未找到/);
});

it("groups hits by module and path and preserves their order inside each file", () => {
	const first = {module: "a", path: "Test.java", line: 1};
	const second = {...first, module: "b"};
	const third = {...first, line: 5};
	assert.deepEqual(groupFiles([first, second, third]), [[first, third], [second]]);
});
