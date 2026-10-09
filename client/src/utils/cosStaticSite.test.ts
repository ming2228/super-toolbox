import {it} from "node:test";
import assert from "node:assert/strict";

const helpers = await import("./cosStaticSite.ts").catch(() => null);

it("removes only the selected root folder and keeps nested directories", () => {
	assert.ok(helpers, "folder selection helpers are implemented");
	const files = [{name: "index.html", webkitRelativePath: "dist/index.html"}, {name: "a.js", webkitRelativePath: "dist/assets/a.js"}];
	assert.deepEqual(helpers.selectedSitePaths(files), ["index.html", "assets/a.js"]);
});

it("rejects mixed roots and duplicate destinations", () => {
	assert.ok(helpers, "folder selection helpers are implemented");
	assert.throws(() => helpers.selectedSitePaths([{name: "a", webkitRelativePath: "dist/a"}, {name: "b", webkitRelativePath: "other/b"}]));
	assert.throws(() => helpers.selectedSitePaths([{name: "a", webkitRelativePath: "dist/a"}, {name: "a", webkitRelativePath: "dist/a"}]));
});
