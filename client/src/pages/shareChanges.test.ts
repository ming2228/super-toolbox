import assert from "node:assert/strict";
import {it} from "node:test";
import type {ResourceShare} from "../http/accounts.ts";
import {canShareHttp, httpGrants, revoke, roleChanges, selection, shareMatrix, update} from "./shareChanges.ts";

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

const collection = {id: "c:1", name: "API", parentId: null, delegate: true, editor: true};
const apiFeatures = ["http-client"];
const apiUsers = [{to: "a", features: apiFeatures}, {to: "b", features: []}];

it("grants only the HTTP parent and distinguishes inherited from independent child grants", () => {
	const first = httpGrants(collection, shareMatrix([], apiUsers, []), new Set());
	const changes = update([], first.eligible, true);
	assert.deepEqual(changes.map(c => [c.resourceId, c.kind, c.to]), [["c:1", "http", "a"]]);
	const cellsFor = shareMatrix([], apiUsers, changes);
	const parent = httpGrants(collection, cellsFor, new Set());
	const folder = httpGrants({...collection, id: "f:2"}, cellsFor, parent.inherited);
	assert.equal(folder.eligible.length, 0);
	const request = {...collection, id: "r:3"};
	const sent = [{...direct, kind: "http" as const, resourceId: request.id}];
	const child = httpGrants(request, shareMatrix(sent, apiUsers, changes), folder.inherited);
	assert.equal(child.active.length, 1);
	assert.deepEqual(update(changes, child.active, false).map(c => c.delegate), [false, null]);
});

it("switches a role between HTTP access levels, keeping delegation and supporting undo", () => {
	const sent = [{...role, kind: "http" as const, resourceId: collection.id, delegate: true}];
	const recipients = [{roleId: role.roleId, features: apiFeatures}];
	const grants = httpGrants(collection, shareMatrix(sent, recipients, []), new Set());
	const changes = grants.switchEditor([], true);
	assert.deepEqual(roleChanges(sent, apiFeatures, changes), [
		{kind: "http", resourceId: "c:1", delegate: null},
		{kind: "httpEditor", resourceId: "c:1", delegate: true}
	]);
	assert.deepEqual(roleChanges(sent, [], changes), [{kind: "http", resourceId: "c:1", delegate: null}]);
	const edited = httpGrants(collection, shareMatrix(sent, recipients, changes), new Set());
	assert.deepEqual(edited.switchEditor(changes, false), []);
});

it("does not elevate delegated HTTP use access to editor", () => {
	const received = {...collection, id: "share-123", editor: false};
	assert.equal(canShareHttp({...received, delegate: false}), false);
	assert.equal(canShareHttp(received), true);
	const rows = httpGrants(received, shareMatrix([], apiUsers, []), new Set());
	const changes = update([], rows.eligible, true);
	const grants = httpGrants(received, shareMatrix([], apiUsers, changes), new Set());
	assert.equal(selection(grants.editable).disabled, true);
	assert.deepEqual(grants.switchEditor(changes, true), changes);
	assert.deepEqual(update(changes, grants.active, true, true).map(c => [c.kind, c.resourceId, c.delegate]),
		[["http", "share-123", true]]);
});
