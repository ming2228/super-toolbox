import {test} from "node:test";
import assert from "node:assert/strict";
import {resolve} from "node:path/posix";
import {gitRoutes} from "../core/routes/git.ts";
import {Result} from "../core/entity/Result.ts";
import type {Router} from "../core/router.ts";
import {getVaultDb} from "../core/utils/vaultDb.ts";
import {clearSystemGitCache} from "../core/utils/git/driver.ts";
import {useMemoryStore} from "./memoryStore.ts";

useMemoryStore();

test("reveal only passes a registered root or valid linked worktree to the file manager", async t => {
	t.after(clearSystemGitCache);
	getVaultDb().prepare("INSERT INTO git_repo (id, name, path, update_at) VALUES (?, ?, ?, ?)").run("id", "repo", "/repo", 0);
	const linked = "/工作树 $(literal)";
	const opened: string[] = [];
	const probed: string[] = [];
	const list = ["/repo", linked, "/stale", "/foreign", "/repo/sub"].map(path =>
		"worktree " + path + "\0HEAD abcdef1\0" + (path === "/stale" ? "prunable missing\0" : "") + "\0"
	).join("");
	Object.assign(Reflect.get(globalThis, "host"), {
		git(op: string, raw: string) {
			const args = JSON.parse(raw);
			const value = (value: unknown) => JSON.stringify({value});
			switch (op) {
				case "resolve": return value(resolve(...args));
				case "exists": return value(true);
				case "stat": return value({dir: true});
				case "real": return value(args[0]);
				case "reveal": opened.push(args[0]); return value(null);
			}
			assert.equal(op, "git");
			const [, dir, ...command] = args[0];
			const ok = (stdout: string) => value({code: 0, stdout, stderr: ""});
			if (!dir) return ok("git version 2.50");
			probed.push(dir);
			switch (command.join(" ")) {
				case "worktree list --porcelain -z": return ok(list);
				case "rev-parse --git-common-dir": return ok(dir === "/foreign" ? "/other/.git" : "/repo/.git");
				case "rev-parse --show-toplevel": return ok((dir === "/repo/sub" ? "/repo" : dir) + "\n");
				default: throw Error("unexpected Git command");
			}
		}
	});
	let handler: Parameters<Router["post"]>[2] | undefined;
	await gitRoutes({
		get() {}, put() {}, patch() {}, delete() {}, addHook() {}, setErrorHandler() {},
		post(path, fn) {
			if (path === "/repos/:id/reveal" && typeof fn === "function") handler = fn as typeof handler;
		}
	});
	async function request(worktree?: string, localRoot = true, id = "id") {
		assert.ok(handler);
		const result = await handler({
			method: "POST", protocol: "http", headers: {},
			params: {id}, query: {worktree}, localRoot, body: {localRoot: true}
		}, {header() {}, send(value) {return value;}});
		assert.ok(result instanceof Result);
		return result.getCode();
	}
	assert.equal(await request(undefined, false), 403);
	assert.equal(await request(undefined, true, "missing"), 404);
	assert.deepEqual(probed, []);
	for (const path of ["/outside", "/repo/..", "--help", "/stale", "/foreign", "/repo/sub"]) {
		assert.equal(await request(path), 400, path);
	}
	assert.ok(probed.every(path => ["/repo", "/foreign", "/repo/sub"].includes(path)));
	assert.deepEqual(opened, []);
	assert.equal(await request(), 200);
	assert.equal(await request(linked), 200);
	assert.deepEqual(opened, ["/repo", linked]);
});
