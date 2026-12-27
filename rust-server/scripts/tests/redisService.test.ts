import {describe, it} from "node:test";
import {createRequire} from "node:module";
import assert from "node:assert/strict";
import Redis from "../storage/redis.js";
import {DELETE_LIST_INDEX, normalizeScanPattern, removeListItem, writeString} from "../core/utils/redisService.js";

describe("normalizeScanPattern", () => {
	it("empty becomes star", () => {
		assert.equal(normalizeScanPattern(""), "*");
		assert.equal(normalizeScanPattern("  "), "*");
	});

	it("plain text becomes contains match", () => {
		assert.equal(normalizeScanPattern("s"), "*s*");
		assert.equal(normalizeScanPattern("session"), "*session*");
	});

	it("glob patterns are unchanged", () => {
		assert.equal(normalizeScanPattern("user:*"), "user:*");
		assert.equal(normalizeScanPattern("key:?"), "key:?");
	});
});

describe("Redis string saves", () => {
	it("keeps the TTL and sends binary bytes through the Hex bridge", async () => {
		const calls: string[][] = [];
		const client = {
			set: async (...args: string[]) => {calls.push(["SET", ...args]); return "OK" as const;},
			setHex: async (...args: string[]) => {calls.push(["HEX", ...args]); return "OK" as const;}
		};
		await writeString(client, {key: "str", value: "ff"}, false);
		await writeString(client, {key: "bin", value: "ff00", encoding: "binary"}, false);
		await writeString(client, {key: "bin", value: "ff00", encoding: "binary", ttl: 9}, true);
		await writeString(client, {key: "str", value: "", ttl: 0}, false);
		assert.deepEqual(calls, [
			["SET", "str", "ff", "XX", "KEEPTTL"],
			["HEX", "bin", "ff00", "XX", "KEEPTTL"],
			["HEX", "bin", "ff00", "NX", "EX", "9"],
			["SET", "str", "", "XX"]
		]);
	});

	it("does not recreate expired keys during a normal save", async () => {
		const client = {set: async () => null, setHex: async () => null};
		await assert.rejects(writeString(client, {key: "k", value: "v"}, false), {statusCode: 404});
		await assert.rejects(writeString(client, {key: "k", value: "v"}, true), /已存在/);
	});
});

describe("Redis list deletes", () => {
	it("executes directional removes with only LRANGE and LREM permissions", async t => {
		const {LuaFactory} = createRequire(new URL("../../../client/package.json", import.meta.url))("wasmoon");
		const lua = await new LuaFactory().createEngine();
		t.after(() => lua.global.close());
		await lua.doString(`
			local rows = {"A", "B", "A", "C", "A"}
			redis = {
				sha1hex = function() return "marker" end,
				pcall = function() return {err="NOPERM"} end,
				call = function(cmd, key, a, b)
					if cmd == "LRANGE" then
						local subset = {}
						for i = a+1, math.min(#rows,b+1) do table.insert(subset,rows[i]) end
						return subset
					end
					if cmd == "LREM" then
						local first, last = 1, #rows
						if a == -1 then first, last = last, first end
						for i = first, last, a do
							if rows[i] == b then table.remove(rows,i); return 1 end
						end
						return 0
					end
					error("NOPERM " .. cmd)
				end
			}
			local function remove(index, expected)
				KEYS, ARGV = {"list"}, {tostring(index), expected}
				${DELETE_LIST_INDEX}
			end
			assert(remove(0, "wrong") == 0)
			local ok, err = pcall(remove, 2, "A")
			assert(not ok and string.find(err, "NOPERM LSET"))
			assert(table.concat(rows) == "ABACA")
			assert(remove(3, "C") == 1 and table.concat(rows) == "ABAA")
			assert(remove(3, "A") == 1 and table.concat(rows) == "ABA")
			assert(remove(0, "A") == 1 and table.concat(rows) == "BA")
			rows = {"A"}
			for i = 2, 520 do rows[i] = "B" end
			rows[521] = "A"
			assert(remove(520, "A") == 1 and rows[1] == "A" and #rows == 520)
		`);
	});

	it("passes both index and expected value to one operation and rejects stale rows", async () => {
		const calls: string[][] = [];
		const client = {
			deleteListIndex: async (_script: string, key: string, index: number, value?: string) => {
				calls.push([key, String(index), value!]);
				return calls.length === 1 ? 1 : 0;
			},
			lrem: async () => assert.fail("indexed delete must not send a standalone LREM")
		};
		await removeListItem(client, "list", {index: 2, value: "A"});
		await assert.rejects(removeListItem(client, "list", {index: 0, value: ""}), {statusCode: 409});
		await assert.rejects(removeListItem(client, "list", {index: -1}), {statusCode: 400});
		assert.deepEqual(calls, [["list", "2", "A"], ["list", "0", ""]]);
	});

	it("falls back only on rejected EVAL and deletes precisely the watched duplicate", async t => {
		const client = new Redis({host:"unused", port:0, db:0});
		const calls: string[] = [];
		const rows: (string | null)[] = ["A", "\0super-toolbox:0", "A", "B", "A", null, "\ufffd"];
		let error = "An error was signalled by the server - NOPERM: this user has no permissions to run the 'eval' command";
		let conflict = false, denyMulti = false;
		const previous = Object.getOwnPropertyDescriptor(globalThis, "host");
		t.after(() => {
			if (previous) Object.defineProperty(globalThis, "host", previous);
			else Reflect.deleteProperty(globalThis, "host");
		});
		Object.defineProperty(globalThis, "host", {configurable:true, value:{
			redis(_id:number, command:string, raw:string) {
				calls.push(command);
				if (command === "eval") {
					assert.equal(JSON.parse(raw)[1], "1");
					return JSON.stringify({error});
				}
				if (command === "lrangeForDelete") return JSON.stringify({value:rows});
				if (command === "multi" && denyMulti) return JSON.stringify({error:"NOPERM MULTI"});
				if (command === "pipeline") {
					const commands = JSON.parse(raw) as string[][];
					assert.deepEqual(commands.pop(), ["EXEC"]);
					const result = conflict ? null : commands.map(([cmd,key,a,b]) => {
						assert.equal(key, "list");
						if (cmd === "LSET") {rows[Number(a)] = b; return "OK";}
						assert.equal(cmd, "LREM");
						const i = a === "1" ? rows.indexOf(b) : rows.lastIndexOf(b);
						assert.notEqual(i, -1);
						rows.splice(i, 1);
						return 1;
					});
					return JSON.stringify({value:[...commands.map(() => "QUEUED"), result]});
				}
				return JSON.stringify({value:"OK"});
			}
		}});
		const remove = (index:number,value="A") => removeListItem(client,"list",{index,value});
		await assert.rejects(remove(5, "\ufffd"), {statusCode:409});
		assert.deepEqual(calls, ["eval","watch","lrangeForDelete","unwatch"]);
		await remove(6, "\ufffd");
		assert.deepEqual(rows, ["A","\0super-toolbox:0","A","B","A",null]);
		calls.length = 0;
		await remove(2);
		assert.deepEqual(rows, ["A","\0super-toolbox:0","B","A",null]);
		assert.deepEqual(calls.slice(0,5), ["eval","watch","lrangeForDelete","multi","pipeline"]);
		error = "An error was signalled by the server - ERR: unknown command 'eval', with args beginning with:";
		await remove(3);
		assert.deepEqual(rows, ["A","\0super-toolbox:0","B",null]);
		conflict = true;
		await assert.rejects(remove(0), {statusCode:409});
		await assert.rejects(remove(2), {statusCode:409});
		assert.deepEqual(rows, ["A","\0super-toolbox:0","B",null]);
		denyMulti = true;
		calls.length = 0;
		await assert.rejects(remove(0), /NOPERM MULTI/);
		assert.ok(!calls.includes("pipeline"));
		for (error of ["Redis 命令超时","NOPERM this user has no permissions to run the 'lrem' command","ERR Error running script"]) {
			calls.length = 0;
			await assert.rejects(remove(0), {message:error});
			assert.deepEqual(calls, ["eval"]);
		}
	});
});
