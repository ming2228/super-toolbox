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

// Wasmoon's allocator does not cover JS allocations. Bound the shape before
// parseExact builds any arrays or objects. Only the generated literal crosses
// back into Lua, using the same escaping and number handling as the input.
function jsonLiteral(text:string): string | false {
	let depth=0, nodes=1;
	for(let i=0;i<text.length;i++) {
		const c=text[i];
		if(c==='"') {
			while(++i<text.length && text[i]!=='"') if(text[i]==="\\") i++;
		} else if(c==="[" || c==="{") {
			if(++depth>128) return "";
			while(/[ \r\n\t]/.test(text[i+1])) i++;
			if(text[i+1]!=="]" && text[i+1]!=="}") nodes++;
		} else if(c==="]" || c==="}") {
			if(--depth<0) return false;
		} else if(c===",") nodes++;
		if(nodes>65536) return "";
	}
	try {
		return "return " + luaLiteral(parseExact(text));
	} catch(error) {
		if(error instanceof SyntaxError || error instanceof RangeError) return false;
		throw error;
	}
}

const runner = String.raw`
${decimalLibrary}
local null, arrays, active = {}, {}, {}
local function array(t)
	t = t or {}
	arrays[t] = true
	return t
end
local jsonLimit = "JSON 解析超出大小或复杂度限制"
local escapes = {['"']='\\"', ['\\']='\\\\', ['\b']='\\b', ['\f']='\\f', ['\n']='\\n', ['\r']='\\r', ['\t']='\\t'}
local function quote(s, compact)
	assert(utf8.len(s), "结果字符串不是有效的 UTF-8")
	return '"' .. s:gsub('[%z\1-\31\\"]', function(ch)
		return (compact and escapes[ch]) or string.format("\\u%04x", ch:byte())
	end) .. '"'
end
-- Keep the public helper's traversal state isolated from the default result
-- encoder. A caught row error must not leave later rows marked as cyclic.
local function encode(v, ctx, depth)
	if ctx then
		ctx.nodes = ctx.nodes + 1
		if ctx.nodes > 65536 then error(jsonLimit) end
	end
	if digits[v] then return digits[v] end
	if v == null then return "null" end
	local kind = type(v)
	if kind == "string" then return quote(v, ctx) end
	if kind == "boolean" then return tostring(v) end
	if kind == "number" then
		assert(math.abs(v) < math.huge, "结果包含非有限数字")
		return math.type(v) == "integer" and tostring(v) or floatText(v)
	end
	assert(kind == "table", "请用 return 返回可转换为 JSON 的值")
	if ctx and depth >= 128 then error(jsonLimit) end
	local seen = ctx and ctx.seen or active
	assert(not seen[v], "结果存在循环引用")
	seen[v] = true
	local parts, count, numeric = {}, 0, false
	for k, item in pairs(v) do
		count = count + 1
		if type(k) == "string" then
			parts[#parts+1] = ctx and k or quote(k) .. ":" .. encode(item)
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
			parts[i] = encode(v[i], ctx, ctx and depth + 1)
		end
		result = "[" .. table.concat(parts, ",") .. "]"
	else
		if ctx then
			-- Wasmoon's C locale orders strings bytewise, including NULs.
			table.sort(parts)
			for i, k in ipairs(parts) do
				parts[i] = quote(k, true) .. ":" .. encode(v[k], ctx, depth + 1)
			end
		end
		result = "{" .. table.concat(parts, ",") .. "}"
	end
	seen[v] = nil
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
-- Expose only the clock functions. Bound format expansion before entering
-- strftime, where the Lua instruction timeout cannot interrupt the call.
local function date(format, timestamp)
	if type(format) == "string" and (#format > 256 or format:find("\0", 1, true)) then
		error("日期格式不能超过 256 字节或包含 NUL", 2)
	end
	return os.date(format, timestamp)
end
local env = {
	assert=assert, error=error, ipairs=ipairs, pairs=pairs, next=next, select=select,
	tonumber=tonumber, tostring=tostring, type=type, print=log,
	math=copy(math), string=copy(string), table=copy(table), utf8=copy(utf8),
	os={date=date, time=os.time, difftime=os.difftime},
	null=null, array=array, decimal=decimal
}
local literals = {array=array, null=null, exact=exact}
env.data = assert(load(input, "@input", "t", literals))()
env.stringifyJson = function(value)
	local text = encode(value, {seen={},nodes=0}, 0)
	if #text > 8388608 then error(jsonLimit) end
	return text
end
env.tryParseJson = function(text)
	if type(text) ~= "string" then return false, nil end
	if #text > 8388608 then error(jsonLimit) end
	-- The Wasmoon string bridge would stop at a raw NUL.
	if text:find("\0", 1, true) or not utf8.len(text) then return false, nil end
	local literal = jsonLiteral(text)
	if not literal then return false, nil end
	if literal == "" then error(jsonLimit) end
	local build = assert(load(literal, "@json", "t", literals))
	return true, build()
end
-- Keep pcall private. A row exception may hide one record, but resource
-- exhaustion must invalidate the batch rather than return partial results.
local function propagateLimit(value)
	local message = tostring(value)
	if message:find(jsonLimit, 1, true) or message:find("thread timeout exceeded", 1, true) or message:find("not enough memory", 1, true) then
		error(value)
	end
end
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
			if not ok then propagateLimit(value) end
			if ok and value ~= nil then rows[i] = transform and {ok=true, literal=value} or {ok=true, value=value}
			else rows[i] = {ok=false} end
		end
		return rows
	end
end
local samplePrefix = "-- json sample\n"
if script:sub(1, #samplePrefix) == samplePrefix then
	env._sampleRows = function(fn, stage, quota, budget)
		env._sampleRows = nil
		local rows, hits, errors = array(), 0, 0
		for i, item in ipairs(env.data) do
			local ok, value = pcall(fn, item)
			if not ok then
				propagateLimit(value)
			elseif stage == "filter" then
				ok = type(value) == "boolean"
			elseif stage == "sort" then
				if not digits[value] and type(value) ~= "string" and
					(type(value) ~= "number" or not (math.abs(value) < math.huge)) then value = null end
			else
				local valid, result = pcall(encode, value)
				if not valid then
					active = {}
					propagateLimit(result)
					ok = false
				end
			end
			if ok then
				rows[i] = array{true,value}
				if stage ~= "filter" or value then hits = hits+1 end
			else
				rows[i] = array{false,null}
				errors = errors+1
			end
			if hits >= quota or errors >= budget then break end
		end
		return rows
	end
end
local transform, message = load(script, "@transform.lua", "t", env)
if not transform then return false, message, "[]" end
local ok, value = pcall(function() return encode((transform())) end)
return ok, tostring(value), "[" .. table.concat(logs, ",") .. "]"
`;

export async function runLua(factory:LuaFactory, code: string, source: string, logs: string[]): Promise<string> {
	const lua = await factory.createEngine({enableProxy:false, injectObjects:false, traceAllocations:true});
	const vm = lua.global;
	try {
		vm.set("calculate", luaMath);
		vm.set("jsonLiteral", jsonLiteral);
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
