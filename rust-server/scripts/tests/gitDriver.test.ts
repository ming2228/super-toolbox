import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {readOverview} from "../core/utils/git/read.ts";
import {clearSystemGitCache, detectDriver} from "../core/utils/git/driver.ts";

describe("detectDriver", () => {
	it("uses the injected probe", async () => {
		assert.equal(await detectDriver(async () => true), "system");
		assert.equal(await detectDriver(async () => false), "unavailable");
	});
	it("returns the system Git overview and reports a missing executable", async t => {
		const path = "/repo";
		const previous = Object.getOwnPropertyDescriptor(globalThis, "host");
		t.after(() => {
			clearSystemGitCache();
			if (previous) Object.defineProperty(globalThis, "host", previous);
			else Reflect.deleteProperty(globalThis, "host");
		});
		let installed = true;
		const commands = new Map([
			["--version", "git version 2.50"],
			["-C /repo worktree list --porcelain", "worktree /repo\nHEAD abcdef1\nbranch refs/heads/main\n\n"],
			["-C /repo rev-parse --short HEAD", "abcdef1\n"]
		]);
		Object.assign(globalThis, {host: {
			git(op: string, raw: string) {
				const [args] = JSON.parse(raw);
				if (op === "real") return JSON.stringify({value: args});
				if (op === "exists") return JSON.stringify({value: args === path});
				assert.equal(op, "git");
				if (!installed) return JSON.stringify({error: "git not found"});
				const stdout = commands.get(args.join(" "));
				assert.ok(stdout);
				return JSON.stringify({value: {code: 0, stdout, stderr: ""}});
			}
		}});
		clearSystemGitCache();
		assert.deepEqual(await readOverview(path), {
			degraded: false,
			worktrees: [{path, branch: "main", detached: false, shortHash: "abcdef1"}]
		});
		installed = false;
		clearSystemGitCache();
		await assert.rejects(readOverview(path), {statusCode: 400, message: "找不到可用的本机 Git"});
	});
});
