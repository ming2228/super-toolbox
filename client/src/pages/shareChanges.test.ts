import assert from "node:assert/strict";
import {it} from "node:test";
import type {ResourceShare} from "../http/accounts.ts";
import {revoke, roleChanges, selection, shareMatrix, update} from "./shareChanges.ts";

const redis = {kind: "redis", resourceId: "cache"} as const;
const direct: ResourceShare = {...redis, by: "self", to: "a", byName: "self", toName: "a",
	id: "direct", delegate: true, active: true};
const role = {...direct, to: "", roleId: "role", delegate: false, id: "role:redis:cache"};
const users = [{to: "a", features: ["redis"]}, {to: "b", features: ["redis"]}, {to: "c", features: []}];

it("keeps existing delegation and excludes users without access when filling partial grants", () => {
	const cells = shareMatrix([direct, role], users, [])(redis);
	assert.equal(cells.length, 2);
	assert.equal(selection(cells).indeterminate, true);
	const changes = update([], cells, true);
	assert.equal(changes.length, 1);
	assert.equal(changes[0].to, "b");
	assert.equal(changes[0].delegate, false);
	const after = shareMatrix([direct], users, changes)(redis);
	assert.equal(selection(after).checked, true);
	assert.equal(selection(after, true).indeterminate, true);
	assert.deepEqual(update(changes, after, false).map(c => [c.to, c.delegate]), [["a", null]]);
});

it("changes delegation only for shared users, preserving unrelated resources", () => {
	const other = {...redis, resourceId: "other", to: "a", delegate: true};
	const cells = shareMatrix([direct], users, [other])(redis);
	const changes = update([other], cells, false, true);
	assert.equal(changes.length, 2);
	assert.equal(changes[1].to, "a");
	assert.equal(changes[1].delegate, false);
	assert.deepEqual(update(changes, shareMatrix([direct], users, changes)(redis), true, true), [other]);
});

it("keeps role and direct grants independent and removes grants for deleted features", () => {
	const cells = shareMatrix([direct, role], [{roleId: "role", features: ["redis"]}], [])(redis);
	assert.equal(selection(cells).checked, true);
	assert.equal(selection(cells, true).checked, false);
	assert.deepEqual(revoke(role), {...redis, roleId: "role", delegate: null});
	const changes = update([], cells, true, true);
	assert.deepEqual(roleChanges([role], ["redis"], changes), [{...redis, delegate: true}]);
	assert.deepEqual(roleChanges([role], [], changes), [{...redis, delegate: null}]);
	assert.deepEqual(roleChanges([], [], changes), []);
});
