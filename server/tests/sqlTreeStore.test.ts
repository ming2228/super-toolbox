import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quick-sql-tree-"));
	process.env.SQLITE_DIR = tmp;
});
afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("sqlTreeStore", () => {
	it("nested folders, root snippets, sibling name conflict, cycle move, cascade delete", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const projects = await import("../src/utils/sqlProjectStore.js");
		const tree = await import("../src/utils/sqlTreeStore.js");
		ensureVaultDb();
		const p = projects.createCustomProject({name: "p", dialect: "mysql"});
		const rootSql = tree.createSnippet({projectId: p.id, folderId: null, name: "根查询", content: "SELECT 1"});
		assert.equal(rootSql.folderId, null);
		const folder = tree.createFolder({projectId: p.id, parentId: null, name: "订单"});
		const nested = tree.createFolder({projectId: p.id, parentId: folder.id, name: "子"});
		tree.createSnippet({projectId: p.id, folderId: folder.id, name: "待支付"});
		assert.throws(
			() => tree.createFolder({projectId: p.id, parentId: null, name: "订单"}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		assert.throws(
			() => tree.updateFolder(folder.id, {parentId: nested.id}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		const listed = tree.listTree(p.id);
		assert.equal(listed.folders.length, 2);
		assert.equal(listed.snippets.length, 2);
		assert.ok(!("content" in listed.snippets[0]));
		assert.equal(tree.getSnippet(rootSql.id).content, "SELECT 1");
		tree.deleteFolder(folder.id);
		assert.equal(tree.listTree(p.id).folders.length, 0);
		assert.equal(tree.listTree(p.id).snippets.length, 1);
		projects.deleteProject(p.id);
		assert.throws(() => tree.listTree(p.id), (e: Error & {statusCode?: number}) => e.statusCode === 404);
	});

	it("deleteFolder clears active snippet pointer when active snippet is inside deleted folder or descendant", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const projects = await import("../src/utils/sqlProjectStore.js");
		const tree = await import("../src/utils/sqlTreeStore.js");
		ensureVaultDb();
		const p = projects.createCustomProject({name: "p2", dialect: "mysql"});
		const folder = tree.createFolder({projectId: p.id, parentId: null, name: "订单"});
		const nested = tree.createFolder({projectId: p.id, parentId: folder.id, name: "子"});
		const nestedSql = tree.createSnippet({projectId: p.id, folderId: nested.id, name: "待支付"});

		projects.setQuickSqlActive({projectId: p.id, snippetId: nestedSql.id});
		tree.deleteFolder(folder.id);
		const activeAfter = projects.getQuickSqlActive();
		assert.equal(activeAfter.snippetId, null);
		assert.equal(activeAfter.projectId, p.id);

		const folder2 = tree.createFolder({projectId: p.id, parentId: null, name: "库存"});
		const otherSql = tree.createSnippet({projectId: p.id, folderId: null, name: "无关"});
		projects.setQuickSqlActive({projectId: p.id, snippetId: otherSql.id});
		tree.deleteFolder(folder2.id);
		const activeUnaffected = projects.getQuickSqlActive();
		assert.equal(activeUnaffected.snippetId, otherSql.id);
	});
});
