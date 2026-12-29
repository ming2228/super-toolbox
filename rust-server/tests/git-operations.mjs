import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdir, mkdtemp, readFile, realpath, rename, rm, stat, truncate, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, toNamespacedPath} from "node:path";
import {test} from "node:test";
import {startStandalone} from "./standalone.mjs";

async function isolatedRepository(t) {
	const dir = await mkdtemp(join(tmpdir(), "git-operations-"));
	const repo = join(dir, "repo");
	await mkdir(repo);
	const env = {...process.env, GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1"};
	const {service, base, request} = await startStandalone(dir, {env});
	t.after(async () => {
		if (service.exitCode === null) {
			const exit = once(service, "exit");
			service.kill();
			await exit;
		}
		await rm(dir, {recursive: true, force: true});
	});
	const git = (...args) => execFileSync("git", args, {cwd: repo, env, stdio: "pipe", encoding: "utf8"}).trim();
	const write = (path, content) => writeFile(join(repo, path), content + "\n");
	const read = path => readFile(join(repo, path), "utf8");
	async function api(path, body, expected = 200, message) {
		const response = await request(base + "/git/repos" + path, {
			method: body ? "POST" : "GET", headers: {"content-type": "application/json"}, body: JSON.stringify(body)
		});
		const packet = await response.json();
		assert.equal(packet.code, expected, path + " " + packet.message);
		if (message) assert.match(packet.message, message);
		return packet.result;
	}

	git("init", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.invalid");
	git("config", "core.hooksPath", join(dir, "no-hooks"));
	await write(".gitignore", "ignored.txt");
	await write("中文.txt", "base");
	git("add", ".");
	git("commit", "-m", "base");
	const head = git("rev-parse", "HEAD");
	const {id} = await api("", {path: repo});
	const run = (action, body, code, message) => api("/" + id + "/" + action, body, code, message);
	return {dir, repo, git, read, write, head, api, run, base, request};
}

test("relocate restores a renamed repository under its original id and custom name", async t => {
	const {dir, repo, head, api, run, git} = await isolatedRepository(t);
	git("remote", "add", "origin", "https://example.invalid/original.git");
	const original = await run("rename", {name: "我的项目"});
	await run("overview");
	await run("revision");
	const path = join(await realpath(dir), "新目录 renamed");
	await rename(repo, path);
	for (const action of ["overview", "revision"]) {
		assert.equal((await run(action, undefined, 404)).reason, "GIT_REPO_MISSING");
	}

	const body = {path, expectedPath: original.path};
	const preview = await run("relocate", {...body, preview: true});
	assert.equal(preview.path, toNamespacedPath(path));
	assert.equal(preview.name, "新目录 renamed");
	assert.equal(preview.existingId, undefined);
	assert.equal(preview.remoteChanged, false);
	execFileSync("git", ["-C", path, "remote", "set-url", "origin", "https://example.invalid/other.git"]);
	assert.equal((await run("relocate", {...body, preview:true})).remoteChanged, true);
	assert.deepEqual(await api(""), [original]);

	const restored = await run("relocate", {...body, path:preview.path, preview: false});
	assert.equal(restored.id, original.id);
	assert.equal(restored.name, original.name);
	assert.equal(restored.path, preview.path);
	assert.deepEqual(await api(""), [restored]);
	assert.equal(await realpath((await run("overview")).worktrees[0].path), path);
	assert.equal((await run("log?skipPushState=1")).commits[0].hash, head);
	assert.equal((await run("selection")).head, head);
	await run("revision");

	await rename(path, repo);
	await run("relocate", {path: repo, expectedPath: original.path, preview: false}, 409);
	assert.deepEqual(await api(""), [restored]);
	const synced = await run("relocate", {path: repo, expectedPath: restored.path, preview: false, syncName: true});
	assert.equal(synced.name, "repo");
	assert.equal(synced.id, original.id);
	assert.equal(synced.path, original.path);
});

test("relocate rejects invalid and already registered paths without changing either record", async t => {
	const {dir, git, api, run} = await isolatedRepository(t);
	const [original] = await api("");
	const expectedPath = original.path;
	const other = join(dir, "other");
	git("init", "-b", "main", other);
	const target = await api("", {path: other});
	const before = await api("");
	for (const path of ["relative", join(dir, "absent"), dir]) {
		await run("relocate", {path, expectedPath, preview: true}, 400);
		await run("relocate", {path, expectedPath, preview: false}, 400);
	}
	const preview = await run("relocate", {path: other, expectedPath, preview: true});
	assert.equal(preview.existingId, target.id);
	await run("relocate", {path: other, expectedPath, preview: false}, 409);
	assert.deepEqual(await api(""), before);
});

test("unrelated histories require explicit consent for the same tips before merging", async t => {
	const {git, write, read, run, head} = await isolatedRepository(t);
	git("switch", "--orphan", "license");
	await write("LICENSE", "license");
	git("add", "LICENSE");
	git("commit", "-m", "license");
	git("switch", "main");
	const body = {branch: "license", targetBranch: "main"};
	const prompt = await run("merge", body);
	assert.equal(prompt.status, "unrelated");
	assert.ok(prompt.confirmation);
	assert.equal(git("rev-parse", "HEAD"), head);
	assert.equal(git("status", "--porcelain"), "");
	assert.equal(git("ls-files", "LICENSE"), "");
	git("commit", "--allow-empty", "-m", "new tip");
	await run("merge", {...body, confirmUnrelated: prompt.confirmation}, 409, /分支已变化/);
	const target = git("rev-parse", "HEAD");
	const source = git("rev-parse", "license");
	const {confirmation} = await run("merge", body);
	const result = await run("merge", {...body, confirmUnrelated: confirmation});
	assert.equal(result.status, "merged");
	assert.equal(git("show", "-s", "--format=%P"), target + " " + source);
	assert.equal(await read("LICENSE"), "license\n");
	assert.equal(await read("中文.txt"), "base\n");
	assert.equal((await run("merge", body)).status, "merged");
});

test("branch actions pin remote merges and upstream selection", async t => {
	const {git, run, head} = await isolatedRepository(t);
	const local = {branch:"main", head, source:"main", sourceHead:head};
	await run("branches/delete", local, 400, /最后一个本地分支/);
	git("remote", "add", "fork", ".");
	git("remote", "add", "origin", ".");
	git("update-ref", "refs/remotes/fork/feature/ui", head);
	git("branch", "--track", "other", "fork/feature/ui");
	const other = {...local, source:"other"};
	await run("branches/delete", local, 400, /不能删除当前分支/);
	await run("branches/delete", {...other, expectedUpstream:"origin/feature/ui"}, 409, /上游分支/);
	git("config", "remote.fork.fetch", "+refs/heads/release:refs/remotes/fork/feature/ui");
	git("config", "branch.other.merge", "refs/heads/release");
	await run("branches/delete", {...other, expectedUpstream:"fork/feature/ui"}, 409, /映射不一致/);
	assert.equal(git("rev-parse", "other"), head);
	git("config", "remote.fork.fetch", "+refs/heads/*:refs/remotes/fork/*");
	git("config", "branch.other.merge", "refs/heads/feature/ui");
	await run("branches/delete", {...other, expectedUpstream:"fork/feature/ui"});
	assert.equal(git("rev-parse", "refs/remotes/fork/feature/ui"), head);
	const hash = git("commit-tree", "HEAD^{tree}", "-p", head, "-m", "remote tip");
	git("update-ref", "refs/remotes/fork/main", hash);
	git("update-ref", "refs/remotes/origin/main", head);
	git("symbolic-ref", "refs/remotes/fork/alias", "refs/remotes/fork/main");
	const body = {branch:"main", targetBranch:"main", remoteSource:{remote:"fork", hash}};
	await run("merge", {...body, branch:"alias"}, 409);
	await run("merge", {...body, remoteSource:{remote:"origin",hash}}, 409);
	await run("merge", {...body, remoteSource:{remote:"fork",hash:head}}, 409);
	assert.equal(git("rev-parse", "HEAD"), head);
	assert.equal((await run("merge", body)).status, "merged");
	assert.equal(git("rev-parse", "HEAD"), hash);
	assert.equal(git("branch", "--show-current"), "main");
});

test("snapshot checks size before hashing an oversized file", async t => {
	const {repo, write, run} = await isolatedRepository(t);
	await write("large.dat", "");
	await truncate(join(repo, "large.dat"), 256 * 1024 * 1024 + 1);
	await run("selection", undefined, 413, /256 MiB/);
	const light = await run("selection?browse=1");
	assert.equal(light.large, true);
	assert.ok(light.raw.includes("? large.dat"));
	await run("selection/prepare", {paths: ["large.dat"], version:light.version}, 413, /256 MiB/);
	assert.match(await run("selection/diff?path=large.dat"), /2 MiB/);
});

test("large listing supports scoped commits, safe discard and lightweight polling", async t => {
	const {repo, git, write, read, run} = await isolatedRepository(t);
	await mkdir(join(repo, "bulk"));
	for (let i = 0; i < 2050; i += 50) {
		await Promise.all(Array.from({length:50}, (_, offset) => write("bulk/" + (i + offset), "keep")));
	}
	await write("index.txt", "staged");
	git("add", "index.txt");
	await write("index.txt", "later");
	const list = await run("selection?browse=1");
	assert.equal(list.large, true);
	assert.equal(list.raw.split("\0").filter(s => s.startsWith("? bulk/")).length, 2050);
	assert.equal("list:" + (await run("revision?large=1")).worktree, list.version);
	const path = "bulk/20";
	assert.match(await run("selection/diff?path=" + path), /keep/);
	const prepare = () => run("selection/prepare", {paths:[path], version:list.version});
	await run("discard", {path, version:list.version}, 409);
	const preview = await run("selection/diff?preview=1&path=" + path);
	assert.match(preview.text, /keep/);
	const guard = await prepare();
	await run("discard", {path:"bulk/21", version:guard.version}, 409);
	await write(path, "edit");
	await run("selection/prepare", {paths:[path], version:list.version, previews:[[path,preview.fingerprint]]}, 409, /预览/);
	await run("discard", {path, version:guard.version}, 409);
	assert.equal(await read(path), "edit\n");
	const commit = {title:"one file", paths:[path], stagedOnly:false};
	await run("commit", {...commit, version:guard.version}, 409);
	await run("commit", {...commit, ...await prepare()});
	assert.equal(git("show","HEAD:" + path), "edit");
	assert.equal(git("diff","--cached","--name-only"), "index.txt");
	assert.equal(git("show",":index.txt"), "staged");
	assert.equal(await read("index.txt"), "later\n");
	await run("selection/prepare", {paths:["bulk/21"], version:list.version}, 409);
	const fresh = await run("selection?browse=1");
	const discard = await run("selection/prepare", {paths:["bulk/21"], version:fresh.version});
	await run("discard", {path:"bulk/21", ...discard});
	await assert.rejects(read("bulk/21"), {code:"ENOENT"});
	assert.equal(await read("bulk/22"), "keep\n");
});

test("MCP settings respond while Git status is waiting for fsmonitor", {skip: process.platform === "win32"}, async t => {
	const {git, dir, repo, run, base, request} = await isolatedRepository(t);
	const hook = join(dir, "monitor");
	await writeFile(hook, `#!/bin/sh
touch .git/started
i=0
while [ ! -f .git/release ] && [ "$i" -lt 100 ]; do
	sleep 0.05
	i=$((i + 1))
done
exit 1
`, {mode: 0o755});
	git("config", "core.fsmonitor", hook);
	let done = false;
	const pending = run("selection").finally(() => { done = true; });
	try {
		for (let i = 0; i < 100 && !done; i++) {
			if (await readFile(join(repo, ".git/started")).then(() => true, () => false)) break;
			await new Promise(resolve => setTimeout(resolve, 30));
		}
		await readFile(join(repo, ".git/started"));
		const settings = await (await request(base + "/mcpSettings/")).json();
		assert.equal(settings.code, 200);
		assert.equal(done, false);
	} finally {
		await writeFile(join(repo, ".git/release"), "");
		await pending;
	}
});

test("overlapping revision polls share a status scan and later polls refresh", {skip: process.platform === "win32"}, async t => {
	const {git, dir, run, read} = await isolatedRepository(t);
	const hook = join(dir, "poll-monitor");
	await writeFile(hook, `#!/bin/sh
echo scan >> .git/polls
sleep 0.6
exit 1
`, {mode: 0o755});
	git("config", "core.fsmonitor", hook);
	// Git may invoke fsmonitor more than once per revision (including for-each-ref).
	await run("revision");
	const one = await read(".git/polls");
	assert.match(one, /^scan/);
	const polls = await Promise.all([run("revision"), run("revision"), run("revision")]);
	assert.deepEqual(polls[1], polls[0]);
	assert.deepEqual(polls[2], polls[0]);
	assert.equal(await read(".git/polls"), one.repeat(2));
	await run("revision");
	assert.equal(await read(".git/polls"), one.repeat(3));
});

test("a blocked commit only queues reads of its own repository", async t => {
	const {dir, git, read, write, head, api, run, base, request} = await isolatedRepository(t);
	const other = join(dir, "other");
	git("clone", "--no-local", ".", other);
	const {id} = await api("", {path: other});
	const linked = join(dir, "linked");
	git("worktree", "add", "-b", "linked", linked);
	const linkedRepo = await api("", {path: linked});
	const hooks = join(dir, "hooks");
	await mkdir(hooks);
	await writeFile(join(hooks, "pre-commit"), `#!/bin/sh
touch .git/started
i=0
while [ ! -f .git/release ]; do
	[ "$i" -lt 200 ] || exit 1
	sleep 0.05
	i=$((i + 1))
done
`, {mode: 0o755});
	git("config", "core.hooksPath", hooks);
	await write("change.txt", "pending");
	const {version} = await run("selection");
	const commit = run("commit", {title: "blocked", version, paths: ["change.txt"], stagedOnly: false});
	let commitDone = false, readDone = false;
	const markCommit = () => { commitDone = true; };
	commit.then(markCommit, markCommit);
	let queued, linkedRead, linkedDone = false;
	try {
		for (let i = 0; i < 150 && !commitDone; i++) {
			if (await read(".git/started").then(() => true, () => false)) break;
			await new Promise(resolve => setTimeout(resolve, 30));
		}
		await read(".git/started");
		queued = run("selection");
		linkedRead = api("/" + linkedRepo.id + "/selection");
		const markLinked = () => { linkedDone = true; };
		linkedRead.then(markLinked, markLinked);
		const markRead = () => { readDone = true; };
		queued.then(markRead, markRead);
		const created = await (await request(base + "/mcpSettings/keys", {
			method: "POST", headers: {"content-type": "application/json", "x-node-tools-mcp-settings": "1"},
			body: JSON.stringify({name: "during-commit", permissions: ["strings"]})
		})).json();
		assert.equal(created.code, 200, created.message);
		const settings = await (await request(base + "/mcpSettings/")).json();
		assert.equal(settings.code, 200, settings.message);
		assert.ok(settings.result.keys.some(key => key.id === created.result.key.id));
		assert.equal((await api("/" + id + "/selection")).head, head);
		assert.equal(commitDone, false, "commit should still be waiting in pre-commit");
		assert.equal(linkedDone, false, "linked worktree passed the blocked commit");
		assert.equal(readDone, false, "read passed the blocked commit");
	} finally {
		await write(".git/release", "");
		await Promise.all([commit, queued, linkedRead]);
	}
	const current = git("rev-parse", "HEAD");
	assert.notEqual(current, head);
	assert.equal((await queued).head, current);
});

test("switch warns before saving when nested ignore rules change", async t => {
	const {git, repo, write, read, run} = await isolatedRepository(t);
	await mkdir(join(repo, "sub"));
	await write("sub/.gitignore", "cache/");
	git("add", ".");
	git("commit", "-m", "original rules");
	git("switch", "-c", "other");
	await write("sub/.gitignore", "tmp/");
	git("commit", "-am", "changed rules");
	git("switch", "main");
	await write("local.txt", "keep");
	const {branch, head, version} = await run("selection");
	const request = {branch: "other", current: branch, head, version};
	for (const save of ["stash", "temp"]) {
		await run("switch", {...request, save, ignoreConfirmed: "true"}, 409, /^忽略规则将变化/);
		assert.equal(git("stash", "list"), "");
		assert.equal(git("rev-parse", "HEAD"), head);
		assert.equal(await read("local.txt"), "keep\n");
	}
	await run("switch", {...request, save: "stash", ignoreConfirmed: true});
	assert.equal(git("branch", "--show-current"), "other");
	assert.equal(git("show", "stash^3:local.txt"), "keep");
});

test("oversized untracked workspaces can switch to any local branch without saving", async t => {
	const {git, repo, write, read, run} = await isolatedRepository(t);
	git("switch", "-c", "legacy");
	git("rm", ".gitignore");
	git("commit", "-m", "missing rules");
	const head = git("rev-parse", "HEAD");
	git("branch", "another");
	git("switch", "main");
	await write(".gitignore", "cache/");
	git("commit", "-am", "ignore cache");
	await run("switch", {branch: "legacy"}, 409, /^忽略规则将变化/);
	await run("switch", {branch: "legacy", ignoreConfirmed: true});
	const request = {branch: "another", current: "legacy", head, untrackedOnly: true};
	await mkdir(join(repo, "cache"));
	await write("cache/0", "keep");
	await run("switch", request, 409, /未超出限制/);
	for (let i = 1; i <= 2000; i += 50) {
		await Promise.all(Array.from({length: 50}, (_, offset) => write("cache/" + (i + offset), "keep")));
	}
	await run("selection", undefined, 413);
	for (const override of [{head: ""}, {current: undefined}, {current: "main"}, {save: "temp"},
		{save: "stash"}, {untrackedOnly: false}]) {
		await run("switch", {...request, ...override}, 409);
	}
	await write("中文.txt", "changed");
	await run("switch", request, 409);
	assert.equal(await read("中文.txt"), "changed\n");
	git("add", "中文.txt");
	await run("switch", request, 409);
	assert.equal(git("show", ":中文.txt"), "changed");
	git("restore", "--staged", "--worktree", "中文.txt");
	await run("switch", request);
	assert.equal(git("branch", "--show-current"), "another");
	assert.equal(git("ls-files", "--others", "--exclude-standard").split("\n").length, 2001);
	const back = {...request, current: "another", branch: "main"};
	await write(".gitignore", "local-only");
	await run("switch", back, 400, /可能覆盖本地文件/);
	assert.equal(await read(".gitignore"), "local-only\n");
	assert.equal(git("branch", "--show-current"), "another");
	await rm(join(repo, ".gitignore"));
	await run("switch", back);
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(await read("cache/2000"), "keep\n");
	assert.equal(git("status", "--porcelain"), "");
	assert.equal(git("stash", "list"), "");
});

test("oversized tracking switches confirm changed ignore rules and protect ignored files", async t => {
	const {git, repo, write, read, run, head} = await isolatedRepository(t);
	const url = "https://example.invalid/repo.git";
	git("remote", "add", "origin", url);
	git("switch", "-c", "source");
	await write(".gitignore", "tmp/");
	await write("ignored.txt", "remote");
	git("add", ".");
	git("commit", "-m", "change rules and track ignored.txt");
	const hash = git("rev-parse", "HEAD");
	git("update-ref", "refs/remotes/origin/topic", hash);
	git("switch", "main");
	const request = {branch: "local-topic", current: "main", head, untrackedOnly: true,
		track: {remote: "origin", branch: "topic", url, hash}};
	const large = join(repo, "large.dat");
	const size = 256 * 1024 * 1024 + 1;
	await write("large.dat", "");
	await truncate(large, size);
	await run("switch", request, 409, /^忽略规则将变化/);
	assert.equal(git("branch", "--list", "local-topic"), "");
	await write("ignored.txt", "keep");
	const confirmed = {...request, ignoreConfirmed: true};
	await run("switch", confirmed, 400, /可能覆盖本地文件 ignored\.txt/);
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(git("branch", "--list", "local-topic"), "");
	assert.equal(await read("ignored.txt"), "keep\n");
	await rm(join(repo, "ignored.txt"));
	await run("switch", confirmed);
	assert.equal(git("branch", "--show-current"), "local-topic");
	assert.equal(git("rev-parse", "--abbrev-ref", "@{upstream}"), "origin/topic");
	assert.equal(git("rev-parse", "HEAD"), hash);
	assert.equal(await read("ignored.txt"), "remote\n");
	assert.equal((await stat(large)).size, size);
	assert.equal(git("stash", "list"), "");
});

test("switch requires a confirmed save even for non-conflicting changes", async t => {
	const {dir, git, read, write, head, run} = await isolatedRepository(t);
	git("branch", "topic");
	const destination = {branch: "topic"};
	async function confirm(save) {
		const {branch, head, version} = await run("selection");
		return {...destination, current: branch, head, version, save};
	}
	const current = () => git("branch", "--show-current");
	await write("ignored.txt", "local");
	await write("new.txt", "untracked");
	await run("switch", destination, 409);
	assert.equal(current(), "main");
	await write("中文.txt", "staged");
	git("add", "中文.txt");
	await write("中文.txt", "unstaged");
	await run("switch", destination, 409);
	await run("switch", {...await confirm("temp"), branch:"topic/child", track:{remote:"origin", branch:"topic"}}, 409);
	assert.equal(git("rev-parse", "HEAD"), head);
	const stale = await confirm("stash");
	await write("new.txt", "updated");
	await run("switch", stale, 409);
	assert.equal(current(), "main");
	assert.equal(git("stash", "list"), "");
	assert.equal(git("show", ":中文.txt"), "staged");
	assert.equal(await read("中文.txt"), "unstaged\n");
	await run("switch", await confirm("stash"));
	assert.equal(current(), "topic");
	assert.equal(git("status", "--porcelain"), "");
	assert.equal(git("show", "stash^2:中文.txt"), "staged");
	assert.equal(git("show", "stash:中文.txt"), "unstaged");
	assert.equal(git("show", "stash^3:new.txt"), "updated");
	assert.equal(await read("ignored.txt"), "local\n");

	await run("switch", {branch: "main"});
	await write("中文.txt", "partial");
	git("add", "中文.txt");
	await write("中文.txt", "final");
	await write("other.txt", "other");
	const hooks = join(dir, "hooks");
	await mkdir(hooks);
	git("config", "core.hooksPath", hooks);
	await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", {mode: 0o755});
	const index = git("ls-files", "--stage");
	await run("switch", await confirm("temp"), 400);
	assert.equal(current(), "main");
	assert.equal(git("rev-parse", "HEAD"), head);
	assert.equal(git("ls-files", "--stage"), index);
	assert.equal(await read("中文.txt"), "final\n");
	assert.equal(await read("other.txt"), "other\n");
	await rm(join(hooks, "pre-commit"));
	await run("switch", await confirm("temp"));
	assert.equal(current(), "topic");
	assert.equal(git("status", "--porcelain"), "");
	assert.equal(git("rev-parse", "main^"), head);
	assert.equal(git("log", "-1", "--format=%s", "main"), "temp");
	assert.equal(git("show", "main:中文.txt"), "final");
	assert.equal(git("show", "main:other.txt"), "other");

	await run("switch", {branch: "main"});
	await write("again.txt", "save me");
	await writeFile(join(hooks, "post-commit"), "#!/bin/sh\necho changed > late.txt\n", {mode: 0o755});
	await run("switch", await confirm("temp"), 409);
	assert.equal(current(), "main");
	assert.equal(git("show", "HEAD:again.txt"), "save me");
	assert.equal(await read("late.txt"), "changed\n");
});

test("branch, stash and cherry-pick operations in an isolated repository", async t => {
	const {repo, git, read, write, head, run} = await isolatedRepository(t);
	const guard = {branch: "main", head};
	const source = {...guard, source: "main", sourceHead: head};

	await run("branches/create", {...source, name: "--force"}, 400);
	await run("branches/create", {...source, name: "@{-1}"}, 400);
	await run("branches/create", {...source, name: "feat/中文", head: "0".repeat(40)}, 409);
	await run("branches/create", {...source, name: "feat/中文"});
	assert.equal(git("branch", "--show-current"), "main");
	await run("branches/rename", {...source, source: "feat/中文", name: "topic"});
	await run("branches/delete", {...source, source: "topic", sourceHead: "0".repeat(40)}, 409);
	await run("branches/delete", {...source, source: "topic"});
	assert.deepEqual((await run("operations")).branches, [{name: "main", hash: head}]);

	await write("ignored.txt", "local");
	await write("中文.txt", "staged");
	git("add", "中文.txt");
	await write("中文.txt", "unstaged");
	await write("new.txt", "untracked");
	const selection = async () => (await run("operations?selection=1")).selection.version;
	const stale = await selection();
	await write("new.txt", "updated");
	await run("stash/push", {...guard, version: stale}, 409);
	await write("预览.txt", "未跟踪内容");
	assert.match(await run("selection/diff?path=" + encodeURIComponent("预览.txt")), /未跟踪内容/);
	await rm(join(repo, "预览.txt"));
	await run("stash/push", {...guard, version: await selection(), message: "暂时保存"});
	assert.equal(git("status", "--porcelain"), "");
	assert.equal(await read("ignored.txt"), "local\n");
	const [entry] = (await run("operations")).stashes;
	assert.match(entry.subject, /暂时保存/);
	await run("stash/apply", {...guard, hash: head}, 409);
	await run("stash/apply", {...guard, hash: entry.hash});
	assert.equal(git("show", ":中文.txt"), "staged");
	assert.equal(await read("中文.txt"), "unstaged\n");
	assert.equal(await read("new.txt"), "updated\n");
	assert.equal(git("rev-parse", "refs/stash"), entry.hash);
	const list = () => run("stash/list");
	const snapshot = await list();
	assert.match(snapshot.restoreBlocked, /未提交/);
	assert.equal(snapshot.stashes.length, 1);
	const [saved] = snapshot.stashes;
	assert.equal(saved.branch, "main");
	assert.equal(saved.fileCount, 2);
	assert.ok(saved.time > 0);
	const original = {...guard, hash: saved.hash, index: 0};
	await write(".git/toolbox-stash.lock", "other worker");
	await run("stash/drop", original, 409);
	assert.equal(await read(".git/toolbox-stash.lock"), "other worker\n");
	await rm(join(repo, ".git/toolbox-stash.lock"));
	await run("stash/pop", original, 400);
	const {files} = await run("stash/files?hash=" + saved.hash);
	assert.deepEqual(files.map(file => [file.kind, file.path]), [
		["tracked", "中文.txt"], ["index", "中文.txt"], ["untracked", "new.txt"]
	]);
	for (const [i, text] of ["+unstaged", "+staged", "+updated"].entries()) {
		const params = new URLSearchParams({...files[i], hash: saved.hash});
		assert.ok((await run("stash/diff?" + params)).diff.includes(text));
	}
	await run("stash/diff?hash=" + saved.hash + "&kind=tracked&path=*", undefined, 400);
	await run("stash/files?hash=" + head, undefined, 409);
	const duplicate = async () => (await run("operations?selection=1")).duplicate;
	assert.equal((await duplicate()).count, 1);
	await write("new.txt", "different");
	assert.equal(await duplicate(), undefined);
	await write("new.txt", "updated");
	await write("中文.txt", "different");
	assert.equal(await duplicate(), undefined);
	await write("中文.txt", "unstaged");
	git("add", "中文.txt");
	assert.equal(await duplicate(), undefined);
	await write("中文.txt", "staged");
	git("add", "中文.txt");
	await write("中文.txt", "unstaged");
	await run("stash/push", {...guard, version: await selection(), message: "重复保存"});
	const clean = await list();
	assert.equal(clean.restoreBlocked, "");
	assert.equal(clean.stashes.length, 2);
	assert.equal(clean.stashes[1].hash, original.hash);
	await run("stash/drop", original, 409);
	await run("stash/pop", original, 409);
	await run("stash/drop", {...original, index: undefined}, 400);
	assert.equal(git("status", "--porcelain"), "");
	await run("stash/apply", {...original, index: 1});
	assert.equal((await duplicate()).count, 2);
	await run("stash/drop", {...original, index: 1});
	assert.equal(await read("new.txt"), "updated\n");
	assert.equal(git("show", ":中文.txt"), "staged");
	assert.equal((await list()).stashes.length, 1);
	await run("stash/push", {...guard, version: await selection(), message: "再次保存"});
	const destination = {...guard, hash: clean.stashes[0].hash, index: 1};
	// Simulate an ignored file that would collide with the untracked stash parent.
	await write(".git/info/exclude", "new.txt");
	await write("new.txt", "local");
	await run("stash/pop", destination, 400);
	assert.equal(await read("new.txt"), "local\n");
	assert.equal((await list()).stashes.length, 2);
	await rm(join(repo, "new.txt"));
	await write(".git/info/exclude", "");
	await run("stash/pop", destination);
	assert.equal(await read("new.txt"), "updated\n");
	assert.equal(git("show", ":中文.txt"), "staged");
	assert.equal(await read("中文.txt"), "unstaged\n");
	const [remaining] = (await list()).stashes;
	assert.match(remaining.subject, /再次保存/);
	await run("stash/drop", {...guard, hash: remaining.hash, index: 0});
	assert.deepEqual((await list()).stashes, []);
	await run("cherry-pick", {...guard, hash: head}, 400);
	git("add", ".");
	git("commit", "-m", "ours");
	const ours = git("rev-parse", "HEAD");
	const current = {...guard, head: ours};
	git("switch", "-c", "topic", head);
	await write("中文.txt", "theirs");
	git("commit", "-am", "theirs");
	const theirs = git("rev-parse", "HEAD");
	await write("ignored.txt", "incoming");
	git("add", "-f", "ignored.txt");
	git("commit", "-m", "ignored");
	const incoming = git("rev-parse", "HEAD");
	git("switch", "main");
	await write("ignored.txt", "local");
	await run("branches/delete", {...current, source: "topic", sourceHead: incoming}, 400);
	await run("cherry-pick", {...current, hash: incoming}, 400);
	assert.equal(await read("ignored.txt"), "local\n");
	await run("switch", {branch: "topic"}, 400);
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(await read("ignored.txt"), "local\n");
	await run("merge", {branch:"topic", targetBranch:"main"}, 400);
	assert.equal(await read("ignored.txt"), "local\n");
	assert.equal(git("rev-parse", "HEAD"), ours);
	assert.equal(git("status", "--porcelain"), "");
	const matches = await run("log?all=1&search=theirs");
	assert.deepEqual(matches.commits.map(commit => commit.hash), [theirs]);
	const query = "compare?from=" + head + "&to=" + theirs;
	assert.deepEqual(await run(query), [{status: "M", path: "中文.txt"}]);
	assert.match(await run(query + "&path=" + encodeURIComponent("中文.txt")), /\+theirs/);
	const pick = {...current, hash: theirs};
	assert.equal((await run("cherry-pick", pick)).status, "conflicts");
	assert.deepEqual((await run("operations")).cherryPick, {commit: theirs, conflicts: ["中文.txt"]});
	const resume = {...current, commit: theirs, version: await selection()};
	await run("cherry-pick/continue", resume, 400);
	await run("cherry-pick/abort", {...resume, commit: incoming}, 409);
	await run("cherry-pick/abort", resume);
	assert.equal(git("status", "--porcelain"), "");
	assert.equal(git("rev-parse", "HEAD"), ours);
	assert.equal((await run("cherry-pick", pick)).status, "conflicts");
	const conflict = await run("conflict?path=" + encodeURIComponent("中文.txt"));
	await run("conflict/resolve", {path: "中文.txt", version: conflict.version, choice: "theirs"});
	await run("cherry-pick/abort", resume, 409);
	await run("cherry-pick/continue", {...resume, version: await selection()});
	assert.equal(await read("中文.txt"), "theirs\n");
	assert.equal(git("log", "-1", "--format=%s"), "theirs");
	assert.equal(git("status", "--porcelain"), "");
	assert.equal((await run("operations")).cherryPick, undefined);

	// A stash from the CLI can have two parents and overlapping file/directory paths.
	await rm(join(repo, "中文.txt"));
	await mkdir(join(repo, "中文.txt"));
	await write("中文.txt/child.txt", "child-only");
	git("add", "-A");
	git("stash", "push", "-m", "目录替换");
	const [replacement] = (await list()).stashes;
	assert.equal(replacement.fileCount, 2);
	const path = encodeURIComponent("中文.txt");
	const preview = await run("stash/diff?hash=" + replacement.hash + "&kind=tracked&path=" + path);
	assert.match(preview.diff, /-theirs/);
	assert.doesNotMatch(preview.diff, /child-only/);
	const unusual = process.platform === "win32" ? "新文件 1.txt" : "@\n新文件 *.txt";
	await write(unusual, "untracked-only");
	git("stash", "push", "-u", "-m", "仅新增文件");
	const [added, prior] = (await list()).stashes;
	assert.equal(added.fileCount, 1);
	assert.equal(prior.hash, replacement.hash);
	assert.deepEqual((await run("stash/files?hash=" + added.hash)).files, [{path: unusual, kind: "untracked", status: "A"}]);
	await run("stash/pop", {branch: "main", head: git("rev-parse", "HEAD"), index: 0, hash: added.hash});
	assert.equal(await read(unusual), "untracked-only\n");
	assert.equal((await list()).stashes[0].hash, replacement.hash);
});

async function pointerFixture(t, conflict = false) {
	const fixture = await isolatedRepository(t);
	const {git, write, run} = fixture;
	const path = "nested/child one";
	const child = (...args) => git("-C", path, ...args);
	git("-c", "protocol.file.allow=always", "submodule", "add", fixture.repo, path);
	git("commit", "-m", "add child");
	const first = child("rev-parse", "HEAD");
	git("switch", "-c", "develop");
	await write(path + "/tracked", "new");
	child("add", "tracked");
	child("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "next");
	const second = child("rev-parse", "HEAD");
	if (conflict) await write("中文.txt", "incoming");
	git("commit", "-am", "move pointer");
	const hash = git("rev-parse", "HEAD");
	git("switch", "main");
	child("checkout", "--detach", first);
	if (conflict) {
		await write("中文.txt", "local");
		git("commit", "-am", "local");
	}
	const guard = {branch: "main", head: git("rev-parse", "HEAD")};
	const merge = (code, message) => run("merge", {branch: "develop", targetBranch: "main"}, code, message);
	return {...fixture, child, path, first, second, hash, guard, merge};
}

test("merge updates only the gitlink and still reports real text conflicts", async t => {
	const {merge, child, git, path, first, second, run, write, hash} = await pointerFixture(t, true);
	const result = await merge();
	assert.equal(result.status, "conflicts");
	assert.deepEqual(result.merge.conflicts, ["中文.txt"]);
	assert.equal(git("rev-parse", ":" + path), second);
	assert.equal(child("rev-parse", "HEAD"), first);
	await run("merge/abort", {targetBranch: "main"});
	assert.equal(git("status", "--porcelain"), "");
	assert.equal((await merge()).status, "conflicts");
	await write("中文.txt", "resolved");
	git("add", "中文.txt");
	const {version} = await run("selection");
	await run("commit", {version, paths: ["中文.txt", path], title: "merge develop", stagedOnly: true});
	assert.equal(git("rev-parse", "HEAD^2"), hash);
	assert.equal(git("rev-parse", "HEAD:" + path), second);
	assert.equal(child("rev-parse", "HEAD"), first);
});

test("fast-forward protects hidden child edits and preserves ignored files", async t => {
	const {merge, child, git, path, first, second, read, write, repo} = await pointerFixture(t);
	git("config", "submodule." + path + ".ignore", "all");
	await write(path + "/new", "keep");
	await merge(400, /子模块|未提交/);
	assert.equal(await read(path + "/new"), "keep\n");
	await rm(join(repo, path, "new"));
	await write(path + "/ignored.txt", "keep");
	git("config", "submodule.recurse", "true");
	assert.equal((await merge()).status, "merged");
	assert.equal(git("rev-parse", "HEAD:" + path), second);
	assert.equal(child("rev-parse", "HEAD"), first);
	assert.equal(await read(path + "/ignored.txt"), "keep\n");
});

test("cherry-pick can continue after resolving text alongside a staged gitlink", async t => {
	const {run, git, path, guard, hash, second, write} = await pointerFixture(t, true);
	assert.equal((await run("cherry-pick", {...guard, hash})).status, "conflicts");
	git("config", "diff.ignoreSubmodules", "all");
	await write("中文.txt", "local");
	git("add", "中文.txt");
	await run("cherry-pick/continue", {...guard, commit: hash, version: (await run("selection")).version});
	assert.equal(git("rev-parse", "HEAD:" + path), second);
});

test("switch and hard reset leave submodule files in place", async t => {
	const {run, git, path, child, first, second, guard, hash, write, read} = await pointerFixture(t);
	git("config", "submodule.recurse", "true");
	await run("switch", {branch: "develop"});
	assert.equal(git("rev-parse", ":" + path), second);
	assert.equal(child("rev-parse", "HEAD"), first);
	child("checkout", "--detach", second);
	const reset = {branch: "develop", head: hash, hash: guard.head, mode: "hard", discardChanges: true};
	await write(path + "/tracked", "keep");
	await run("reset", reset, 400, /子模块/);
	assert.equal(await read(path + "/tracked"), "keep\n");
	child("restore", "tracked");
	await run("reset", reset);
	assert.equal(git("rev-parse", ":" + path), first);
	assert.equal(child("rev-parse", "HEAD"), second);
});

test("revert continues with the original child checkout but rejects unstaged edits", async t => {
	const {run, git, path, child, first, second, hash, write} = await pointerFixture(t, true);
	git("switch", "develop");
	child("checkout", "--detach", second);
	await write("中文.txt", "another");
	git("commit", "-am", "overlap");
	const guard = {branch: "develop", head: git("rev-parse", "HEAD"), commit: hash};
	assert.equal((await run("revert", {...guard, hash})).status, "conflicts");
	await write("中文.txt", "resolved");
	git("add", "中文.txt");
	await write("中文.txt", "unstaged");
	await run("revert/continue", guard, 400, /暂存/);
	git("restore", "中文.txt");
	await run("revert/continue", guard);
	assert.equal(git("rev-parse", "HEAD:" + path), first);
	assert.equal(child("rev-parse", "HEAD"), second);
});

test("stash explains pointer drift and direct hard reset can undo a switch", async t => {
	const {run, git, path, child, guard, hash, first, write, read} = await pointerFixture(t);
	await run("switch", {branch: "develop"});
	await write("中文.txt", "pending");
	const current = {branch: "develop", head: hash};
	await run("stash/push", {...current, version: (await run("selection")).version}, 400, /Stash.*子模块/);
	assert.equal(await read("中文.txt"), "pending\n");
	assert.equal(git("stash", "list"), "");
	git("restore", "中文.txt");
	await run("reset", {...current, hash: guard.head, mode: "hard", discardChanges: true});
	assert.equal(git("rev-parse", ":" + path), first);
	assert.equal(child("rev-parse", "HEAD"), first);
});

test("gitlink replacement with an ordinary file remains blocked", async t => {
	const {git, path, merge, child, first} = await pointerFixture(t);
	git("rm", "--cached", path);
	const blob = git("rev-parse", "HEAD:中文.txt");
	git("update-index", "--add", "--cacheinfo", "100644", blob, path);
	const tree = git("write-tree");
	git("branch", "-f", "develop", git("commit-tree", tree, "-p", "HEAD", "-m", "replace gitlink"));
	git("restore", "--staged", path);
	await merge(400, /替换子模块/);
	assert.equal(child("rev-parse", "HEAD"), first);
});

test("oversized workspace switch accepts a gitlink without touching untracked files", async t => {
	const {run, git, path, child, guard, first, second, write, read} = await pointerFixture(t);
	for (let i = 0; i < 2050; i += 50) {
		await Promise.all(Array.from({length: 50}, (_, offset) => write("temp-" + (i + offset), "keep")));
	}
	await run("switch", {branch: "develop", current: guard.branch, head: guard.head, untrackedOnly: true});
	assert.equal(git("rev-parse", ":" + path), second);
	assert.equal(child("rev-parse", "HEAD"), first);
	assert.equal(await read("temp-2049"), "keep\n");
});
