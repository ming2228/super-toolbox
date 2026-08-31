import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	ancestorEffective,
	buildInheritPreviewGroups,
	emptySkip,
	inheritGroupHasContent,
	listAncestorLayers,
	mergeHeaderLayers,
	toggleSkipList,
	type AncestorLayer,
	type SkipHolder
} from "./inheritSkip.ts";

const selfOn: SkipHolder = emptySkip();
const selfSkipC: SkipHolder = {...emptySkip(), skipInheritPre: ["c"]};

function layer(
	id: string,
	kind: "collection" | "folder",
	skip: Partial<SkipHolder> = {}
): AncestorLayer {
	return {
		id,
		kind,
		name: id,
		preOps: [],
		postOps: [],
		headers: [],
		...emptySkip(),
		...skip
	};
}

describe("ancestorEffective", () => {
	it("is true when no path node skips the ancestor", () => {
		assert.equal(ancestorEffective("pre", "c", [selfOn]), true);
		assert.equal(ancestorEffective("post", "c", [selfOn, emptySkip()]), true);
	});

	it("is false when the current node skips the ancestor", () => {
		assert.equal(ancestorEffective("pre", "c", [selfSkipC]), false);
	});

	it("is false when a closer-to-root node skips the ancestor", () => {
		const folder = {...emptySkip(), skipInheritHeaders: ["c"]};
		assert.equal(ancestorEffective("headers", "c", [selfOn, folder]), false);
	});
});

describe("mergeHeaderLayers", () => {
	it("later layers override earlier ones case-insensitively", () => {
		assert.deepEqual(
			mergeHeaderLayers([
				[{key: "Authorization", value: "outer", enabled: true}],
				[{key: "authorization", value: "inner", enabled: true}]
			]),
			[{key: "authorization", value: "inner", enabled: true}]
		);
	});

	it("skips disabled and blank keys", () => {
		assert.deepEqual(
			mergeHeaderLayers([
				[
					{key: "A", value: "1", enabled: false},
					{key: "  ", value: "x", enabled: true},
					{key: "B", value: "2", enabled: true}
				]
			]),
			[{key: "B", value: "2", enabled: true}]
		);
	});
});

describe("buildInheritPreviewGroups", () => {
	it("marks blockedByAncestor when a closer-to-root node skipped the ancestor", () => {
		const groups = buildInheritPreviewGroups(
			[layer("c", "collection"), layer("f", "folder", {skipInheritPre: ["c"]})],
			"pre",
			selfOn
		);
		assert.equal(groups[0].inherited, false);
		assert.equal(groups[0].blockedByAncestor, true);
		assert.equal(groups[0].title, "合集「c」");
		assert.equal(groups[1].inherited, true);
		assert.equal(groups[1].blockedByAncestor, false);
	});

	it("lets the current node turn off inherit without blockedByAncestor", () => {
		const groups = buildInheritPreviewGroups([layer("c", "collection")], "pre", selfSkipC);
		assert.equal(groups[0].inherited, false);
		assert.equal(groups[0].blockedByAncestor, false);
	});

	it("inheritGroupHasContent is false for empty ops and headers", () => {
		const groups = buildInheritPreviewGroups(
			[layer("c", "collection"), layer("f", "folder")],
			"pre",
			selfOn
		);
		assert.equal(inheritGroupHasContent(groups[0], "pre"), false);
		assert.equal(
			inheritGroupHasContent({...groups[0], ops: [{type: "print", message: "x"}]}, "pre"),
			true
		);
		assert.equal(inheritGroupHasContent({headers: []}, "headers"), false);
		assert.equal(
			inheritGroupHasContent({headers: [{key: "A", value: "1", enabled: true}]}, "headers"),
			true
		);
	});
});

describe("listAncestorLayers", () => {
	it("walks folders outer-to-inner then prepends the collection", () => {
		const layers = listAncestorLayers(
			{
				id: "c",
				name: "col",
				mockEnabled: false,
				mockPort: 0,
				updateAt: 0,
				preOps: [],
				postOps: [],
				headers: [{key: "H", value: "1", enabled: true}],
				swaggerSourceUrl: null,
				swaggerBasicUsername: null,
				swaggerBasicPassword: null
			},
			[
				{
					id: "inner",
					collectionId: "c",
					parentId: "outer",
					name: "inner",
					sortOrder: 0,
					updateAt: 0,
					preOps: [],
					postOps: [],
					headers: [],
					...emptySkip()
				},
				{
					id: "outer",
					collectionId: "c",
					parentId: null,
					name: "outer",
					sortOrder: 0,
					updateAt: 0,
					preOps: [],
					postOps: [],
					headers: [],
					...emptySkip()
				}
			],
			"inner"
		);
		assert.deepEqual(
			layers.map((l) => l.id),
			["c", "outer", "inner"]
		);
	});
});

describe("toggleSkipList", () => {
	it("adds on inherit off and removes on inherit on", () => {
		assert.deepEqual(toggleSkipList([], "c", false), ["c"]);
		assert.deepEqual(toggleSkipList(["c", "f"], "c", true), ["f"]);
		assert.deepEqual(toggleSkipList(["c"], "c", false), ["c"]);
	});
});
