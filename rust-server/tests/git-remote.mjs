import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {devNull, tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "./standalone.mjs";

test("Git remote operations use a temporary bare repository and reject stale or unsafe requests", async t => {
	const dir = await mkdtemp(join(tmpdir(), "toolbox-remote-"));
	const env = {...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid"};
	const {service, base, request} = await startStandalone(dir, {env});
	t.after(async () => {
		if (service.exitCode === null) {
			const done = once(service, "exit");
			service.kill();
			await done;
		}
		await rm(dir, {recursive: true, force: true});
	});
	async function api(path, body, expected = 200) {
		const res = await request(base + "/git" + path, {method: body ? "POST" : "GET",
			headers: {"content-type": "application/json"}, body: JSON.stringify(body)});
		const packet = await res.json();
		assert.doesNotMatch(JSON.stringify(packet), /fixture-secret/);
		assert.equal(packet.code, expected, path + " " + (body?.action || "") + " " + packet.message);
		return packet.result;
	}
	const git = (cwd, ...args) => execFileSync("git", args, {cwd, env, stdio: "pipe", encoding: "utf8"}).trim();
	const source = join(dir, "source"), url = join(dir, "bare.git"), path = join(dir, "本地 repo");
	git(dir, "init", "-b", "main", source);
	git(source, "commit", "--allow-empty", "-m", "first");
	git(source, "branch", "topic/test");
	git(dir, "clone", "--bare", source, url);
	git(source, "remote", "add", "origin", url);
	const proxied = await request(base + "/git/clone", {
		method: "POST", headers: {"content-type": "application/json", "x-forwarded-for": "192.0.2.1"},
		body: JSON.stringify({url, path, localRoot: true})
	});
	assert.equal((await proxied.json()).code, 403);
	for (const unsafe of ["https://fixture-secret@example.invalid/repo", "https://example.invalid/repo?token=fixture-secret",
		"ext::x", "--upload-pack=bad", "file:///some/path", "http://example.invalid/repo"]) {
		await api("/clone", {url: unsafe, path}, 400);
	}
	const repo = await api("/clone", {url, path});
	await api("/clone", {url, path}, 400);
	const endpoint = "/repos/" + repo.id + "/remote";
	const send = (action, body = {}, expected) => api(endpoint, {remote: "origin", url, action, ...body}, expected);
	const initial = await api(endpoint);
	assert.equal(initial.upstream, "origin/main");
	assert.deepEqual(initial.counts, {ahead: 0, behind: 0});
	assert.deepEqual(initial.remotes, [{name: "origin", url}]);
	const topic = initial.branches.find(b => b.branch === "topic/test");
	assert.ok(topic);
	await send("track", {...topic, create: true, local: "feature"});
	assert.equal(git(path, "rev-parse", "--abbrev-ref", "feature@{u}"), "origin/topic/test");
	await send("track", {...topic, local: "main"});
	assert.equal((await api(endpoint)).upstream, "origin/topic/test");
	await send("track", {...initial.branches.find(b => b.branch === "main"), local: "main"});
	const auth = {helper: "none", ssh: "system"};
	await send("auth", {auth});
	assert.deepEqual((await api(endpoint)).auth, auth);
	await send("auth", {auth: {...auth, helper: "store"}}, 400);
	await send("test");
	await send("add", {remote: "--invalid"}, 400);
	await send("add", {remote: "second"});
	assert.equal((await api(endpoint)).remotes.length, 2);
	git(path, "remote", "add", "unsafe", "https://fixture-secret@example.invalid/repo");
	assert.equal((await api(endpoint)).remotes.find(r => r.name === "unsafe").url, null);
	await send("fetch", {remote: "unsafe"}, 409);
	const guard = {current: "main", branch: "main", head: initial.head};
	await send("push", guard, 400);
	await send("delete", topic, 400);
	git(source, "commit", "--allow-empty", "-m", "second");
	git(source, "push", "origin", "main", "main:topic/test");
	await send("delete", {...topic, confirm: "origin/topic/test"}, 409);
	await send("fetch");
	assert.deepEqual((await api(endpoint)).counts, {ahead: 0, behind: 1});
	await send("delete", {...topic, confirm: "origin/topic/test"}, 409);
	const updated = (await api(endpoint)).branches.find(b => b.branch === "topic/test");
	await send("delete", {...updated, confirm: "origin/topic/test"});
	assert.equal(git(url, "branch", "--list", "topic/test"), "");
	await writeFile(join(path, "local"), "unsaved");
	await send("pull", guard, 409);
	await rm(join(path, "local"));
	await send("pull", guard);
	assert.equal(git(path, "rev-parse", "HEAD"), git(source, "rev-parse", "HEAD"));
	git(path, "commit", "--allow-empty", "-m", "third");
	assert.deepEqual((await api(endpoint)).counts, {ahead: 1, behind: 0});
	await send("push", {...guard, confirm: "origin/main"}, 409);
	const head = git(path, "rev-parse", "HEAD");
	await send("push", {...guard, head, confirm: "origin/main"});
	assert.equal(git(url, "rev-parse", "main"), head);
	git(path, "switch", "-c", "publish");
	await send("push", {current: "publish", branch: "publish", head, confirm: "origin/publish"});
	assert.equal((await api(endpoint)).upstream, "origin/publish");
	git(path, "switch", "main");
	git(path, "commit", "--allow-empty", "-m", "local");
	git(source, "pull", "--ff-only", "origin", "main");
	git(source, "commit", "--allow-empty", "-m", "independent");
	git(source, "push", "origin", "main");
	const local = git(path, "rev-parse", "HEAD");
	await send("pull", {...guard, head: local}, 409);
	assert.equal(git(path, "rev-parse", "HEAD"), local);
	assert.deepEqual((await api(endpoint)).counts, {ahead: 1, behind: 1});
});
