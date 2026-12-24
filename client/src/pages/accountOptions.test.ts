import assert from "node:assert/strict";
import {it} from "node:test";
import type {Account} from "../http/accounts.ts";
import {canGrant, grantedItems, grantOptions, grantRequest, initialGrant, newGrantItem, shareRecipients, userOptions} from "./accountOptions.ts";

function account(id: string, parentId: string | null, status: Account["status"] = "active"): Account {
	return {id, username: id, parentId, status, custodianId: status === "orphan" ? "root" : null,
		features: [], delegable: [], deleted: status === "deleted", disabled: status === "disabled"};
}

it("limits direct grants to active descendants and excludes root-only features including Git", () => {
	const users = [account("root", null), account("a", "root"), account("b", "a"),
		account("c", null, "orphan"), account("d", "c", "frozen"), account("e", "a", "disabled"),
		account("f", "root", "deleted")];
	const accounts = new Map(users.map(user => [user.id, user]));
	assert.deepEqual(userOptions(accounts, "root").map(option => option.value), ["a", "b"]);
	const me = users[0];
	me.delegable = ["redis", "lan-share", "server-settings", "project-runner", "mcp-settings", "git", "future-tool"];
	me.delegableProjectLevel = "full";
	assert.deepEqual(grantOptions(me), ["project-runner", "mcp-settings"]);
	assert.ok(canGrant(me, [{feature: "project-runner", level: "full", delegate: true}]));
});

it("defaults to query and caps role binding and re-delegation independently of usage rights", () => {
	const me = account("a", "root");
	me.delegable = ["project-runner"];
	me.projectLevel = "full";
	const item = newGrantItem("project-runner");
	assert.deepEqual(item, {feature: "project-runner", delegate: false, level: "query"});
	assert.deepEqual(grantOptions(me), []);
	assert.equal(canGrant(me, [item]), false);
	me.delegableProjectLevel = "query";
	assert.deepEqual(grantOptions(me), ["project-runner"]);
	assert.ok(canGrant(me, [item]));
	assert.ok(canGrant(me, [{...item, delegate: true}]));
	assert.equal(canGrant(me, [{...item, level: "full"}]), false);
	assert.equal(canGrant(me, [item, newGrantItem("mcp-settings")]), false);
	assert.ok(canGrant(me, []), "a role may grant only data shares");
});

it("allows cross-level moves and reassignment but excludes cycles and unchanged parents", () => {
	const users = [account("root", null), account("a", "root"), account("b", "a"),
		account("c", "b"), account("d", "root"), account("e", null, "orphan")];
	const accounts = new Map(users.map(user => [user.id, user]));
	const parents = (moving: Account) => userOptions(accounts, "root", moving).map(option => option.value);
	assert.deepEqual(parents(users[1]), ["d"]);
	assert.deepEqual(parents(users[2]), ["root", "d"]);
	assert.deepEqual(parents(users[5]), ["root", "a", "b", "c", "d"]);
});

it("preselects the clicked user or role in the multi-select fields", () => {
	const user = initialGrant("a");
	assert.deepEqual(user.targets, ["a"]);
	assert.equal(user.scope, "selected");
	assert.equal(user.kind, "direct");
	const role = initialGrant(undefined, "admin");
	assert.equal(role.kind, "role");
	assert.deepEqual(role.roleIds, ["admin"]);
	assert.deepEqual(role.targets, []);
});

it("sends only the selected scope and mode when switching between grants and role bindings", () => {
	const items = [newGrantItem("mcp-settings"), {...newGrantItem("project-runner"), delegate: true, level: "full" as const}];
	const targets = ["a", "b"];
	const roleIds = ["admin", "developer"];
	const selection = {...initialGrant(), targets, roleIds, items};
	assert.deepEqual(grantRequest({...selection, scope: "all", kind: "role"}),
		{action: "assign", targets: null, roleIds});
	assert.deepEqual(grantRequest({...selection, kind: "role"}), {action: "assign", targets, roleIds});
	assert.deepEqual(grantRequest(selection), {action: "assign", targets, items});
	assert.deepEqual(grantRequest({...selection, scope: "all"}), {action: "assign", targets: null, items});
});

it("shows the effective project level after an upstream downgrade without editing the template", () => {
	const items = [newGrantItem("mcp-settings"), {...newGrantItem("project-runner"), level: "full" as const}];
	const grant = {id: "grant", by: "a", to: "b"};
	assert.deepEqual(grantedItems(items, grant), items);
	assert.deepEqual(grantedItems(items, {...grant, activeFeatures: []}), []);
	assert.deepEqual(grantedItems(items, {...grant, activeFeatures: ["project-runner"], activeProjectLevel: "query"}),
		[newGrantItem("project-runner")]);
	assert.equal(items[1].level, "full");
});

it("includes all active descendants for editing, including recipients of existing grants", () => {
	const users = [account("a", "root"), account("b", "a"), account("c", "b"), account("d", "a", "disabled"),
		account("e", "a", "frozen"), account("f", "root"), account("g", "a")];
	for (const user of users.slice(0, -1)) user.features = ["redis"];
	const snapshot = {me: "a", users, roles: [], grants: [], shares: [
		{id: "1", kind: "redis" as const, by: "a", to: "b", byName: "a", toName: "b",
			resourceId: "share-2", active: true, delegate: false}
	]};
	assert.deepEqual(shareRecipients(snapshot).map(u => u.id), ["b", "c", "g"]);
});
