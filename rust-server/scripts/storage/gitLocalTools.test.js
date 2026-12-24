import assert from "node:assert/strict";
import {test} from "node:test";
import {z} from "zod";
import {registerGitLocalTools} from "./gitLocalTools.js";

const tools = new Map();
registerGitLocalTools((name, description, fields, effect, request) => {
    assert(!tools.has(name), name);
    const schema = z.strictObject({repoId: z.string(), worktree: z.string().optional(), ...fields});
    tools.set(name, {schema, effect, request});
});

const target = {repoId: "repo", worktree: "/repo/worktree"};
const guard = {branch: "main", head: "a".repeat(40)};
const hash = "b".repeat(40), version = "c".repeat(64);
const path = "src/中文 *[1].txt";
const commit = {title: "提交说明", description: "第一行\n第二行", paths: [path], version, stagedOnly: false};
const revert = {...guard, commit: hash};
const pick = {...revert, version};
const source = {...guard, source: "topic", sourceHead: hash};
const stash = {...guard, hash, index: 0};

function request(name, body) {
    const tool = tools.get(name);
    return tool.request(tool.schema.parse({...target, ...body}));
}

test("local Git tools fix the route and forward only parsed operation fields", () => {
    const cases = [
        ["git_commit", "commit", commit],
        ["git_discard", "discard", {path, version}],
        ["git_switch", "switch", {branch: "topic"}],
        ["git_merge", "merge", {branch: "topic", targetBranch: "main"}],
        ["git_merge_abort", "merge/abort", {targetBranch: "main"}],
        ["git_conflict_resolve", "conflict/resolve", {path, version, choice: "ours"}],
        ["git_revert", "revert", {...guard, hash: "123ABCD"}],
        ["git_revert_continue", "revert/continue", revert],
        ["git_revert_abort", "revert/abort", revert],
        ["git_reset", "reset", {...guard, hash, mode: "hard", discardChanges: true}],
        ["git_cherry_pick", "cherry-pick", {...guard, hash: "d".repeat(64)}],
        ["git_cherry_pick_continue", "cherry-pick/continue", pick],
        ["git_cherry_pick_abort", "cherry-pick/abort", pick],
        ["git_branch_create", "branches/create", {...source, name: "feat/中文"}],
        ["git_branch_rename", "branches/rename", {...source, name: "fix/docs"}],
        ["git_branch_delete", "branches/delete", source],
        ["git_stash_push", "stash/push", {...guard, version, message: "临时保存"}],
        ["git_stash_apply", "stash/apply", {...guard, hash}],
        ["git_stash_pop", "stash/pop", stash],
        ["git_stash_drop", "stash/drop", {...stash, branch: null}]
    ];
    assert.equal(tools.size, cases.length);
    for (const [name, route, body] of cases) {
        const {schema, effect} = tools.get(name);
        assert.equal(z.toJSONSchema(schema, {io: "input"}).additionalProperties, false);
        assert(["external", "destructive", "write"].includes(effect), name);
        assert.deepEqual(request(name, body), {route, body}, name);
        for (const key of ["route", "action", "command", "args"]) {
            assert(!schema.safeParse({...target, ...body, [key]: "custom"}).success, name);
        }
    }
});

test("selection preserves literal paths, disallows duplicate or unsafe paths and permits empty merge results", () => {
    for (const paths of [[], [path, path], ["/tmp/file"], ["C:\\file"], ["a/../b"], ["a\\..\\b"], ["\0"]]) {
        assert.throws(() => request("git_commit", {...commit, paths}));
    }
    for (const fields of [{title: "   "}, {title: "x\ny"}, {version: undefined}, {stagedOnly: "true"}]) {
        assert.throws(() => request("git_commit", {...commit, ...fields}));
    }
    const merge = {...commit, paths: [], stagedOnly: true};
    assert.deepEqual(request("git_commit", merge).body, merge);
});

test("conflict choices preserve empty manual text and hard reset requires explicit confirmation", () => {
    const manual = {path, version, choice: "manual", content: ""};
    assert.deepEqual(request("git_conflict_resolve", manual).body, manual);
    for (const fields of [{content: undefined}, {choice: "theirs"}, {choice: "other"}, {content: "\0"}]) {
        assert.throws(() => request("git_conflict_resolve", {...manual, ...fields}));
    }
    assert.throws(() => request("git_conflict_resolve", {...manual, content: "文".repeat(350000)}));
    for (const discardChanges of [false, undefined, "true"]) {
        assert.throws(() => request("git_reset", {...guard, hash, mode: "hard", discardChanges}));
    }
    assert.equal(request("git_reset", {...guard, hash, mode: "soft"}).body.mode, "soft");
});

test("local operations require matching guard fields and reject option-like refs and invalid stash indices", () => {
    for (const name of ["--force", "@{-1}", "topic..old", "a/.hidden", "branch.lock", "main:other", ""]) {
        assert.throws(() => request("git_branch_create", {...source, name}));
    }
    for (const [name, body] of [
        ["git_branch_delete", {...source, sourceHead: undefined}],
        ["git_revert_abort", guard],
        ["git_cherry_pick", {...guard, hash: "123abcd"}],
        ["git_cherry_pick_continue", revert],
        ["git_cherry_pick_abort", {...pick, head: "HEAD"}],
        ["git_stash_push", {...guard, version, message: "a\nb"}],
        ["git_stash_apply", {...stash, index: -1}],
        ["git_stash_pop", {...stash, index: 0.5}],
        ["git_stash_drop", {...guard, hash}]
    ]) assert.throws(() => request(name, body), name);
});
