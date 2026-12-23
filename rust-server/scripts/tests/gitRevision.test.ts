import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {lstatSync, mkdtempSync, rmSync, utimesSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {isAbsolute, join, resolve} from "node:path";
import {test} from "node:test";
import {readRevision} from "../core/utils/git/selection.ts";

test("Git polling distinguishes local refs, index, working files and the entire stash list", async t => {
	const dir = mkdtempSync(join(tmpdir(), "git-revision-"));
	const repo = join(dir, "repo");
	const env: NodeJS.ProcessEnv = {...process.env, GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid"};
	for (const name of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) delete env[name];
	const git = (...args: string[]) => execFileSync("git", args, {cwd: dir, env, stdio: "pipe", encoding: "utf8"});
	const run = (...args: string[]) => git("-C", repo, ...args);
	const previous = Object.getOwnPropertyDescriptor(globalThis, "host");
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, "host", previous);
		else Reflect.deleteProperty(globalThis, "host");
		rmSync(dir, {recursive: true, force: true});
	});
	const result = (value: unknown) => JSON.stringify({value});
	Object.assign(globalThis, {host: {
		absolute: isAbsolute,
		crypto(op: string, raw: string) {
			if (op === "encode64") return result(Buffer.from(raw).toString("base64"));
			assert.equal(op, "hash");
			const hash = createHash("sha256");
			for (const chunk of JSON.parse(raw)) hash.update(Buffer.from(chunk, "base64"));
			return result(hash.digest("hex"));
		},
		git(op: string, raw: string) {
			const params = JSON.parse(raw);
			if (op === "resolve") return result(resolve(...params));
			if (op === "real") return result(params[0]);
			if (op === "lstat") {
				const stat = lstatSync(params[0], {bigint: true});
				return result({size: Number(stat.size), mtime: String(stat.mtimeNs), dir: stat.isDirectory()});
			}
			assert.equal(op, "git");
			assert.ok(!params[0].some((arg: string) => ["fetch", "hash-object", "diff"].includes(arg)));
			return result({code: 0, stdout: git(...params[0]), stderr: ""});
		}
	}});
	const revision = (worktree?: string) => readRevision(repo, worktree);
	git("init", "-b", "main", repo);
	const empty = await revision();
	assert.deepEqual(await revision(), empty);
	const name = join(repo, "a b");
	writeFileSync(name, "one");
	const untracked = await revision();
	assert.notEqual(untracked.worktree, empty.worktree);
	writeFileSync(name, "two");
	utimesSync(name, 1700000000, 1700000000);
	assert.notEqual((await revision()).worktree, untracked.worktree);
	run("add", ".");
	const staged = await revision();
	writeFileSync(name, "new");
	run("add", ".");
	assert.notEqual((await revision()).worktree, staged.worktree);
	run("commit", "-m", "initial");
	const clean = await revision();
	assert.notEqual(clean.refs, empty.refs);
	assert.equal(clean.worktree, empty.worktree);
	run("update-ref", "refs/remotes/origin/main", "HEAD");
	const remote = await revision();
	assert.notEqual(remote.refs, clean.refs);
	assert.equal(remote.worktree, clean.worktree);
	writeFileSync(name, "edit");
	const edit = await revision();
	writeFileSync(name, "next");
	utimesSync(name, 1700000000, 1700000000);
	assert.notEqual((await revision()).worktree, edit.worktree);
	run("stash", "push", "-m", "first");
	writeFileSync(name, "more");
	run("stash", "push", "-m", "second");
	const stashed = await revision();
	assert.notEqual(stashed.stash, remote.stash);
	assert.equal(stashed.refs, remote.refs);
	run("stash", "drop", "stash@{1}");
	assert.notEqual((await revision()).stash, stashed.stash);
	const linked = join(dir, "linked");
	run("worktree", "add", "--detach", linked);
	assert.notEqual((await revision(linked)).refs, (await revision()).refs);
	writeFileSync(join(linked, "new"), "linked only");
	assert.notEqual((await revision(linked)).worktree, (await revision()).worktree);
	const other = join(dir, "other");
	git("init", other);
	await assert.rejects(revision(other), /worktree 不属于该仓库/);
});
