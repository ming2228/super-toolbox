import assert from "node:assert/strict";
import {it} from "node:test";
import type {Account} from "../http/accounts.ts";
import {grantedItems, grantOptions, grantRequest, initialGrant, shareRecipients, userOptions} from "./accountOptions.ts";

function account(id: string, parentId: string | null, status: Account["status"] = "active"): Account {
	return {id, username: id, parentId, status, custodianId: status === "orphan" ? "root" : null,
		features: [], delegable: [], deleted: status === "deleted", disabled: status === "disabled"};
}

it("limits direct grants to active descendants and allows MCP settings but excludes LAN sharing", () => {
	const users = [account("root", null), account("a", "root"), account("b", "a"),
		account("c", null, "orphan"), account("d", "c", "frozen"), account("e", "a", "disabled"),
		account("f", "root", "deleted")];
	const accounts = new Map(users.map(user => [user.id, user]));
	assert.deepEqual(userOptions(accounts, "root").map(option => option.value), ["a", "b"]);
	assert.deepEqual(grantOptions(["redis", "lan-share", "server-settings", "project-runner", "mcp-settings", "git"]), ["redis", "mcp-settings", "git"]);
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
	const items = [{feature: "git", delegate: false}, {feature: "redis", delegate: true}];
	const targets = ["a", "b"];
	const roleIds = ["admin", "developer"];
	const selection = {...initialGrant(), targets, roleIds, items};
	assert.deepEqual(grantRequest({...selection, scope: "all", kind: "role"}),
		{action: "assign", targets: null, roleIds});
	assert.deepEqual(grantRequest({...selection, kind: "role"}), {action: "assign", targets, roleIds});
	assert.deepEqual(grantRequest(selection), {action: "assign", targets, items});
	assert.deepEqual(grantRequest({...selection, scope: "all"}), {action: "assign", targets: null, items});
});

it("shows only active role features when supplied", () => {
	const items = [{feature: "git", delegate: false}, {feature: "redis", delegate: true}];
	assert.deepEqual(grantedItems(items), items);
	assert.deepEqual(grantedItems(items, []), []);
	assert.deepEqual(grantedItems(items, ["redis"]), [items[1]]);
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
