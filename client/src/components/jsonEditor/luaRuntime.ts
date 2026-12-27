import {Decimal, parseExact, stringifyExact} from "../../../../shared/precision.ts";
import {decimalLibrary, luaFloat, luaMath} from "./luaDecimal.ts";
import {LuaFactory} from "wasmoon";
import {restoreJson} from "./databaseJson.ts";

// Build literals only from parsed JSON. Decimal escapes also protect embedded
// NULs and line breaks when Lua reads the input chunk.
function luaLiteral(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "string") {
		return '"' + value.replace(/[\x00-\x1f"\\]/g, ch => "\\" + String(ch.charCodeAt(0)).padStart(3, "0")) + '"';
	}
	if (typeof value === "bigint" || value instanceof Decimal) {
		return "exact(" + luaLiteral(stringifyExact(value)) + ")";
	}
	if (Array.isArray(value)) return "array{" + value.map(luaLiteral).join(",") + "}";
	if (typeof value === "object") {
		return "{" + Object.entries(value).map(([key, item]) => "[" + luaLiteral(key) + "]=" + luaLiteral(item)).join(",") + "}";
	}
	if (typeof value === "number" && !Number.isFinite(value)) throw Error("输入数字超出范围");
	return String(value);
}

const runner = String.raw`
${decimalLibrary}
local null, arrays, active = {}, {}, {}
local function array(t)
	t = t or {}
	arrays[t] = true
	return t
end
local function quote(s)
	assert(utf8.len(s), "结果字符串不是有效的 UTF-8")
	return '"' .. s:gsub('[%z\1-\31\\"]', function(ch)
		return string.format("\\u%04x", ch:byte())
	end) .. '"'
end
local function encode(v)
	if digits[v] then return digits[v] end
	if v == null then return "null" end
	local kind = type(v)
	if kind == "string" then return quote(v) end
	if kind == "boolean" then return tostring(v) end
	if kind == "number" then
		assert(math.abs(v) < math.huge, "结果包含非有限数字")
		return math.type(v) == "integer" and tostring(v) or floatText(v)
	end
	assert(kind == "table", "请用 return 返回可转换为 JSON 的值")
	assert(not active[v], "结果存在循环引用")
	active[v] = true
	local parts, count, numeric = {}, 0, false
	for k, item in pairs(v) do
		count = count + 1
		if type(k) == "string" then
			parts[#parts+1] = quote(k) .. ":" .. encode(item)
		else
			assert(math.type(k) == "integer" and k > 0, "数组下标必须为正整数")
			numeric = true
		end
	end
	local result
	if numeric or (count == 0 and arrays[v]) then
		assert(#parts == 0, "数组不能同时包含对象键")
		for i = 1, count do
			assert(v[i] ~= nil, "数组下标必须从 1 开始且连续")
			parts[i] = encode(v[i])
		end
		result = "[" .. table.concat(parts, ",") .. "]"
	else
		result = "{" .. table.concat(parts, ",") .. "}"
	end
	active[v] = nil
	return result
end

local logs = {}
local function log(...)
	if #logs >= 100 then return end
	local parts = {}
	for i = 1, select("#", ...) do parts[i] = tostring(select(i, ...)) end
	local text = table.concat(parts, " ")
	if #text > 1000 then text = text:sub(1, utf8.offset(text, 0, 1001) - 1) end
	logs[#logs+1] = quote(text)
end
local function copy(lib)
	local t = {}
	for k, v in pairs(lib) do t[k] = v end
	return t
end
local env = {
	assert=assert, error=error, ipairs=ipairs, pairs=pairs, next=next, select=select,
	tonumber=tonumber, tostring=tostring, type=type, print=log,
	math=copy(math), string=copy(string), table=copy(table), utf8=copy(utf8),
	null=null, array=array, decimal=decimal
}
env.data = assert(load(input, "@input", "t", {array=array, null=null, exact=exact}))()
-- Keep pcall private. A row exception may hide one record, but resource
-- exhaustion must invalidate the batch rather than return partial results.
local batchPrefix = "-- database batch\n"
if script:sub(1, #batchPrefix) == batchPrefix then
	env._databaseRows = function(fn, transform)
		env._databaseRows = nil
		local rows = array()
		for i, item in ipairs(env.data) do
			local ok, value = pcall(fn, item)
			if transform and ok and value ~= nil then
				ok, value = pcall(encode, value)
				if not ok then active = {} end
			end
			if not ok then
				local message = tostring(value)
				if message:find("thread timeout exceeded", 1, true) or message:find("not enough memory", 1, true) then
					error(value)
				end
			end
			if ok and value ~= nil then rows[i] = transform and {ok=true, literal=value} or {ok=true, value=value}
			else rows[i] = {ok=false} end
		end
		return rows
	end
end
local transform, message = load(script, "@transform.lua", "t", env)
if not transform then return false, message, "[]" end
local ok, value = pcall(function() return encode(transform()) end)
return ok, tostring(value), "[" .. table.concat(logs, ",") .. "]"
`;

export async function runLua(factory:LuaFactory, code: string, source: string, logs: string[]): Promise<string> {
	const lua = await factory.createEngine({enableProxy:false, injectObjects:false, traceAllocations:true});
	const vm = lua.global;
	try {
		vm.set("calculate", luaMath);
		vm.set("floatText", luaFloat);
		const input = parseExact(source);
		if (code.startsWith("-- database batch\n") && Array.isArray(input)) {
			for (const item of input) restoreJson(item,parseExact);
		}
		vm.set("input", "return " + luaLiteral(input));
		vm.set("script", code);
		vm.loadString(runner, "@runner");
		vm.setMemoryMax(64 * 1024 * 1024);
		const deadline = Date.now() + 2000;
		vm.setTimeout(deadline);
		const [ok, value, output] = vm.runSync();
		if (Date.now() > deadline) throw Error("脚本运行超时（2 秒）");
		logs.push(...JSON.parse(output));
		if (!ok) {
			const match = /^transform\.lua:(\d+):\s*/.exec(value);
			throw Object.assign(new Error(value.slice(match?.[0].length ?? 0, 2000)), {line:match ? Number(match[1]) : undefined});
		}
		return value;
	} catch (error) {
		if (error instanceof Error && /thread timeout exceeded/.test(error.message)) throw Error("脚本运行超时（2 秒）");
		throw error;
	} finally {
		vm.close();
	}
}
