import {afterEach, beforeEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "git-routes-"));
	process.env.SQLITE_DIR = path.join(tmp, "sqlite");
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

function git(cwd: string, args: string[]) {
	execFileSync("git", args, {cwd});
}

function parse(response: {body: string}) {
	return JSON.parse(response.body);
}

describe("git routes", () => {
	it("registers, lists, reads, renames, and removes a repository without deleting it", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		fs.writeFileSync(path.join(root, "a.txt"), "one\n", "utf8");
		git(root, ["add", "a.txt"]);
		execFileSync(
			"git",
			["-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-m", "route commit"],
			{cwd: root}
		);

		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {gitRoutes} = await import("../src/routes/git.js");
		ensureVaultDb();
		const app = Fastify();
		await app.register(gitRoutes);

		try {
			const createdResponse = await app.inject({method: "POST", url: "/repos", payload: {path: root}});
			const created = parse(createdResponse);
			assert.equal(created.success, true);
			assert.equal(created.result.path, fs.realpathSync.native(root));

			const duplicate = parse(await app.inject({method: "POST", url: "/repos", payload: {path: root}}));
			assert.equal(duplicate.success, false);
			assert.equal(duplicate.code, 400);

			const listed = parse(await app.inject({method: "GET", url: "/repos"}));
			assert.equal(listed.result.length, 1);

			const id = created.result.id as string;
			const overview = parse(await app.inject({method: "GET", url: `/repos/${id}/overview?worktree=/ignored`}));
			assert.equal(overview.result.worktrees.length, 1);

			const log = parse(await app.inject({method: "GET", url: `/repos/${id}/log?skip=0`}));
			assert.equal(log.result.commits[0].subject, "route commit");
			const hash = log.result.commits[0].hash as string;

			const files = parse(await app.inject({method: "GET", url: `/repos/${id}/commits/${hash}/files`}));
			assert.deepEqual(files.result, [{path: "a.txt", status: "A"}]);

			const diff = parse(await app.inject({
				method: "GET",
				url: `/repos/${id}/commits/${hash}/diff?path=${encodeURIComponent("a.txt")}`
			}));
			assert.match(diff.result, /one/);

			const renamed = parse(await app.inject({
				method: "POST",
				url: `/repos/${id}/rename`,
				payload: {name: "Renamed"}
			}));
			assert.equal(renamed.result.name, "Renamed");

			const removed = parse(await app.inject({method: "POST", url: `/repos/${id}/delete`}));
			assert.equal(removed.success, true);
			assert.equal(removed.result, null);
			assert.equal(parse(await app.inject({method: "GET", url: "/repos"})).result.length, 0);
			assert.equal(fs.existsSync(root), true);
		} finally {
			await app.close();
		}
	});

	it("rejects an invalid hash before looking up the repository", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {gitRoutes} = await import("../src/routes/git.js");
		ensureVaultDb();
		const app = Fastify();
		await app.register(gitRoutes);

		try {
			const response = parse(await app.inject({
				method: "GET",
				url: "/repos/missing/commits/--output=x/files"
			}));
			assert.equal(response.success, false);
			assert.equal(response.code, 400);
			assert.equal(response.message, "提交哈希不合法");
		} finally {
			await app.close();
		}
	});

	it("returns an empty string for a successful empty diff", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		fs.writeFileSync(path.join(root, "a.txt"), "one\n", "utf8");
		git(root, ["add", "a.txt"]);
		git(root, ["-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-m", "first"]);
		git(root, [
			"-c", "user.email=t@example.com", "-c", "user.name=Test",
			"commit", "--allow-empty", "-m", "empty"
		]);
		const hash = execFileSync("git", ["rev-parse", "HEAD"], {cwd: root, encoding: "utf8"}).trim();

		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {gitRoutes} = await import("../src/routes/git.js");
		ensureVaultDb();
		const app = Fastify();
		await app.register(gitRoutes);

		try {
			const created = parse(await app.inject({method: "POST", url: "/repos", payload: {path: root}}));
			const response = parse(await app.inject({
				method: "GET",
				url: `/repos/${created.result.id}/commits/${hash}/diff?path=${encodeURIComponent("a.txt")}`
			}));
			assert.equal(response.success, true);
			assert.equal(response.result, "");
		} finally {
			await app.close();
		}
	});

	it("commits the working tree through the route", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		git(root, ["config", "user.email", "t@example.com"]);
		git(root, ["config", "user.name", "Test"]);
		fs.writeFileSync(path.join(root, "a.txt"), "one\n", "utf8");
		git(root, ["add", "a.txt"]);
		git(root, ["commit", "-m", "first"]);
		fs.writeFileSync(path.join(root, "a.txt"), "two\n", "utf8");

		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {gitRoutes} = await import("../src/routes/git.js");
		ensureVaultDb();
		const app = Fastify();
		await app.register(gitRoutes);

		try {
			const missingTitle = parse(await app.inject({
				method: "POST",
				url: "/repos/missing/commit",
				payload: {}
			}));
			assert.equal(missingTitle.success, false);
			assert.equal(missingTitle.message, "标题必填");

			const created = parse(await app.inject({method: "POST", url: "/repos", payload: {path: root}}));
			const committed = parse(await app.inject({
				method: "POST",
				url: `/repos/${created.result.id}/commit`,
				payload: {title: "更新说明", description: "第二行"}
			}));
			assert.equal(committed.success, true);
			assert.match(committed.result.hash, /^[0-9a-f]{40}$/i);
			const subject = execFileSync("git", ["log", "-1", "--format=%s"], {cwd: root, encoding: "utf8"}).trim();
			assert.equal(subject, "更新说明");
			const body = execFileSync("git", ["log", "-1", "--format=%b"], {cwd: root, encoding: "utf8"}).replace(/\r\n/g, "\n").trim();
			assert.equal(body, "第二行");
		} finally {
			await app.close();
		}
	});
});
