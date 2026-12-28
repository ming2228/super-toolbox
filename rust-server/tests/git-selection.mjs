import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {startStandalone} from "./standalone.mjs";

test("Git selection protects the index, validates snapshots and limits discard to the requested paths", async t => {
    const dir = await mkdtemp(join(tmpdir(), "toolbox-selection-"));
    const repo = join(dir, "repo");
    await mkdir(repo);
    const env = {...process.env, GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1"};
    const {service, base, request} = await startStandalone(dir, {env});
    t.after(async () => {
        if (service.exitCode === null) {
            const done = once(service, "exit");
            service.kill();
            await done;
        }
        await rm(dir, {recursive: true, force: true});
    });
    const git = (...args) => execFileSync("git", args, {cwd: repo, env, stdio: "pipe", encoding: "utf8"});
    const write = (name, text) => writeFile(join(repo, name), text);
    const read = name => readFile(join(repo, name), "utf8");
    let route = base + "/git/repos";
    async function api(path, body, code = 200) {
        const response = await request(route + path, {
            method: body ? "POST" : "GET", headers: {"content-type": "application/json"}, body: JSON.stringify(body)
        });
        const packet = await response.json();
        assert.equal(packet.code, code, path + " " + JSON.stringify(packet));
        return packet.result;
    }
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "core.hooksPath", join(dir, "no-hooks"));
    route += "/" + (await api("", {path: repo})).id;
    const selection = () => api("/selection");
    const commit = (version, paths, stagedOnly = false, code) =>
        api("/commit", {title: "selected", description: "detail", version, paths, stagedOnly}, code);
    const discard = (version, path, code) => api("/discard", {version, path}, code);

    await write("a", "old\n");
    await utimes(join(repo, "a"), 1700000000, 1700000000);
    const before = await api("/revision");
    assert.deepEqual(Object.keys(before).sort(), ["refs", "stash", "worktree"]);
    assert.deepEqual(await api("/revision?worktree=" + encodeURIComponent(repo)), before);
    await write("a", "one\n");
    const after = await api("/revision");
    assert.notEqual(after.worktree, before.worktree);
    assert.equal(after.refs, before.refs);
    assert.equal(after.stash, before.stash);
    await write("b", "keep staged\n");
    git("add", "b");
    const initial = await selection();
    assert.equal(initial.branch, "main");
    assert.equal(initial.head, "");
    await api("/commit", {title: "unguarded"}, 400);
    await commit(initial.version, [], false, 400);
    await commit(initial.version, ["a"], true, 400);
    await commit(initial.version, ["a", "a"], false, 400);
    await commit(initial.version, ["a"]);
    assert.equal(git("ls-tree", "--name-only", "HEAD"), "a\n");
    assert.equal(git("show", ":b"), "keep staged\n");

    await write("a", "staged\n");
    git("add", "a");
    await write("a", "working\n");
    const mixed = await selection();
    assert.equal(mixed.head, git("rev-parse", "HEAD").trim());
    assert.deepEqual(mixed.files.find(file => file.path === "a"), {path: "a", status: "M", staged: true, unstaged: true});
    assert.match(await api("/selection/diff?path=a&stagedOnly=1"), /\+staged/);
    assert.match(await api("/selection/diff?path=a"), /\+working/);
    await commit(mixed.version, ["a"], true);
    assert.equal(git("show", "HEAD:a"), "staged\n");
    assert.equal(await read("a"), "working\n");
    assert.equal(git("diff", "--cached", "--name-only"), "b\n");
    await commit(mixed.version, ["a"], false, 409);

    const stale = await selection();
    await write("a", "changed\n");
    await commit(stale.version, ["a"], false, 409);
    await discard(stale.version, "a", 409);
    assert.equal(await read("a"), "changed\n");
    const current = await selection();
    git("branch", "-m", "other");
    await commit(current.version, ["a"], false, 409);
    git("branch", "-m", "main");
    await write("b", "later\n");
    const beforeIndex = await selection();
    git("add", "b");
    await write("b", "next!\n");
    git("add", "b");
    await write("b", "later\n");
    await commit(beforeIndex.version, ["b"], true, 409);

    // A failing pre-commit hook must not stage a previously untracked file
    // or replace an unrelated partially staged entry.
    const special = "中文 [1].txt";
    await write(special, "new\n");
    const hooks = join(dir, "hooks");
    await mkdir(hooks);
    await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", {mode: 0o755});
    git("config", "core.hooksPath", hooks);
    const beforeFailure = await selection();
    await api("/commit", {title: "outdated client"}, 400);
    const index = git("ls-files", "--stage");
    await commit(beforeFailure.version, ["a", special], false, 400);
    assert.equal(git("ls-files", "--stage"), index);
    assert.equal((await selection()).version, beforeFailure.version);
    await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\ngit add -A\n");
    await commit(beforeFailure.version, ["a", special], false, 400);
    assert.equal(git("ls-files", "--stage"), index);
    assert.equal((await selection()).version, beforeFailure.version);
    await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n");
    await writeFile(join(hooks, "commit-msg"), "#!/bin/sh\necho checked >> \"$1\"\n", {mode: 0o755});
    const {hash} = await commit(beforeFailure.version, ["a", special]);
    assert.match(git("log", "-1", "--format=%B"), /checked/);
    git("config", "core.hooksPath", join(dir, "no-hooks"));
    assert.equal(git("show", hash + ":" + special), "new\n");
    assert.equal(git("show", hash + ":a"), "changed\n");
    assert.equal(git("show", ":b"), "next!\n");
    assert.equal(await read("b"), "later\n");

    git("mv", special, "renamed");
    const renamed = await selection();
    assert.equal(renamed.files.find(file => file.path === "renamed").oldPath, special);
    await discard(renamed.version, "renamed");
    assert.equal(await read(special), "new\n");
    await discard((await selection()).version, "b");
    await assert.rejects(read("b"), {code: "ENOENT"});
    await write("a", "changed again\n");
    git("add", "a");
    await write("a", "uncommitted\n");
    await discard((await selection()).version, "a");
    assert.equal(await read("a"), "changed\n");

    // A single confirmed snapshot covers edits, an index rename, new files and literal pathspecs.
    git("mv",special,"batch-rename");
    await write("a","pending");
    await write("staged-new","new");
    git("add","staged-new","a");
    await write("a","working");
    await write("extra[1]","delete");
    await write("extra1","keep");
    const paths=["a","batch-rename","extra[1]","staged-new"];
    const version=(await selection()).version;
    for (const bad of [[],["a","a"],["a","../outside"],["extra[1]","missing"]]) {
        await api("/discard",{version,paths:bad},400);
    }
    assert.equal(await read("extra[1]"),"delete");
    assert.equal(await read("a"),"working");
    await write("a","late edit");
    await api("/discard",{version,paths},409);
    assert.equal(await read("extra[1]"),"delete");
    await api("/discard",{version:(await selection()).version,paths});
    assert.equal(await read("a"),"changed\n");
    assert.equal(await read(special),"new\n");
    assert.equal(await read("extra1"),"keep");
    for (const name of paths.slice(1)) await assert.rejects(read(name),{code:"ENOENT"});
    await rm(join(repo,"extra1"));

    await write(".gitignore", "secret\n");
    await write("secret", "keep\n");
    await write("match[1]", "remove\n");
    await write("match1", "keep\n");
    const literal = await selection();
    for (const name of ["secret", "../outside", ".", ":(glob)*", "match*", ".git/index"]) {
        await discard(literal.version, name, 400);
    }
    await discard(literal.version, "match[1]");
    await assert.rejects(read("match[1]"), {code: "ENOENT"});
    assert.equal(await read("match1"), "keep\n");
    assert.equal(await read("secret"), "keep\n");
    if (process.platform !== "win32") {
        const outside = join(dir, "outside");
        await writeFile(outside, "protected\n");
        await symlink(outside, join(repo, "link"));
        await discard((await selection()).version, "link");
        assert.equal(await readFile(outside, "utf8"), "protected\n");
    }
    // A local ignored replacement for a staged deletion is absent from the
    // untracked list. Restoring HEAD over it would silently destroy data.
    git("rm", "--cached", "a");
    await write(".gitignore", "secret\na\n");
    await write("a", "ignored replacement\n");
    await discard((await selection()).version, "a", 400);
    assert.equal(await read("a"), "ignored replacement\n");
    await write(".gitignore", "secret\n");
    assert.match(await api("/selection/diff?path=a"), /\+ignored replacement/);
    assert.doesNotMatch(await api("/selection/diff?path=a&stagedOnly=1"), /ignored replacement/);
    await discard((await selection()).version, "a");
    assert.equal(await read("a"), "changed\n");

    git("switch", "-c", "feature");
    await write("feature", "added\n");
    git("add", "feature");
    git("commit", "-m", "feature");
    git("switch", "main");
    git("merge", "--no-ff", "--no-commit", "feature");
    await write("feature", "after resolution\n");
    const merge = await selection();
    await commit(merge.version, [], false, 400);
    await commit(merge.version, ["feature"], false, 400);
    await commit(merge.version, ["feature"], true);
    assert.equal(git("show", "HEAD:feature"), "added\n");
    assert.equal(await read("feature"), "after resolution\n");
    assert.equal(git("rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").length, 3);
    assert.equal(await read("match1"), "keep\n");

    git("rm", "a");
    await mkdir(join(repo, "a"));
    await write("a/child", "child\n");
    git("add", "a/child");
    await rm(join(repo, "a"), {recursive: true});
    await discard((await selection()).version, "a", 400);
    assert.equal(git("show", ":a/child"), "child\n");
});
