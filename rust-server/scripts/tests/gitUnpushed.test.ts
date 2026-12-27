import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {test} from "node:test";
import {readLog, readPushRefs, readPushState} from "../core/utils/git/read.ts";

test("history marks only commits ahead of the checked-out branch's upstream", async t => {
	const dir = mkdtempSync(join(tmpdir(), "git-history-"));
	const env: NodeJS.ProcessEnv = {...process.env, GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid"};
	for (const name of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) delete env[name];
	const git = (...args: string[]) => execFileSync("git", args, {cwd: dir, env, stdio: "pipe", encoding: "utf8"});
	const previous = Object.getOwnPropertyDescriptor(globalThis, "host");
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, "host", previous);
		else Reflect.deleteProperty(globalThis, "host");
		rmSync(dir, {recursive: true, force: true});
	});
	let revLists = 0;
	Object.assign(globalThis, {host: {
		git(op: string, raw: string) {
			const params = JSON.parse(raw);
			if (op === "resolve") return JSON.stringify({value: resolve(...params)});
			if (op === "real") return JSON.stringify({value: params[0]});
			assert.equal(op, "git");
			if (params[0].includes("rev-list")) revLists++;
			return JSON.stringify({value: {code: 0, stdout: git(...params[0]), stderr: ""}});
		}
	}});
	const state = async () => readPushState(dir, await readPushRefs(dir));
	const log = (skip = 0, search = "", all = false) => readLog(dir, {all, skip, search});
	const marked = async (skip = 0, search = "", all = false) => (await log(skip, search, all)).commits
		.filter(c => c.unpushedTo).map(c => [c.subject, c.unpushedTo]);
	git("init", "-b", "main");
	git("commit", "--allow-empty", "-m", "base");
	assert.equal((await log()).pushNotice, "当前分支尚未发布");
	git("remote", "add", "origin", join(dir, "local.git"));
	git("update-ref", "refs/remotes/origin/main", "HEAD");
	assert.equal((await log()).pushNotice, "当前分支未设置上游");
	git("update-ref", "refs/remotes/origin/release", "HEAD");
	git("branch", "--set-upstream-to=origin/release");
	git("switch", "-c", "other");
	git("commit", "--allow-empty", "-m", "unrelated");
	git("switch", "main");
	git("commit", "--allow-empty", "-m", "one");
	git("commit", "--allow-empty", "-m", "two");
	assert.deepEqual(await marked(0, "", true), [["two", "origin/release"], ["one", "origin/release"]]);
	assert.deepEqual(await marked(1), [["one", "origin/release"]]);
	assert.deepEqual(await marked(0, "base"), []);
	assert.deepEqual(await marked(0, "one"), [["one", "origin/release"]]);
	const before = revLists;
	const plain = await readLog(dir, {all:true, skip:0, search:"one", skipPushState:true});
	assert.deepEqual(plain.commits.map(c => c.subject), ["one"]);
	assert.equal(plain.commits[0].unpushedTo, undefined);
	assert.equal(revLists, before);
	git("update-ref", "refs/remotes/origin/release", "other");
	assert.deepEqual(await marked(), [["two", "origin/release"], ["one", "origin/release"]]);
	const snapshot = await readPushRefs(dir);
	const count = revLists;
	const diverged = await readPushState(dir, snapshot);
	assert.equal(revLists, count + 1);
	assert.deepEqual(diverged.counts, {ahead:2, behind:1});
	assert.deepEqual(diverged.unpushedHashes, [git("rev-parse","HEAD").trim(), git("rev-parse","HEAD^").trim()]);
	git("update-ref", "refs/remotes/origin/release", "HEAD");
	assert.deepEqual(await readPushState(dir, snapshot), diverged);
	assert.deepEqual(await state(), {counts:{ahead:0, behind:0}, unpushedHashes:[]});
	assert.deepEqual(await marked(), []);
	git("update-ref", "-d", "refs/remotes/origin/release");
	assert.equal((await log()).pushNotice, "当前分支没有可用的远端跟踪分支");
	assert.equal((await state()).counts, null);
	git("switch", "--detach");
	assert.deepEqual(await marked(), []);
	assert.equal((await log()).pushNotice, undefined);
});
