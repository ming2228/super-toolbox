import {decimal} from "../../../../shared/precision.ts";

// Cross the Wasm boundary as text. Neither the VM's 64-bit integers nor decimal
// tokens should pass through an intermediate JS double.
export function luaMath(op:string, left:string, right:string) {
	const a = decimal(left);
	if (op === "value") return a.toString();
	const b = decimal(right);
	switch (op) {
		case "plus": return a.plus(b).toString();
		case "minus": return a.minus(b).toString();
		case "times": return a.times(b).toString();
		case "div": return a.div(b).toString();
		case "eq": return a.eq(b);
		case "lt": return a.lt(b);
		case "gt": return a.gt(b);
		case "toFixed": {
			if (!b.isInteger() || b.lt(0) || b.gt(10000) || a.e > 100000) {
				throw Error("toFixed 位数或结果过长");
			}
			return a.toFixed(b.toNumber());
		}
		default: throw Error("未知的 Decimal 方法");
	}
}

export function luaFloat(value:number) {
	if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
		throw Error("浮点结果超出安全范围，请使用 decimal() 处理");
	}
	return String(value);
}

export const decimalLibrary = String.raw`
local digits = setmetatable({}, {__mode="k"})
local methods = {}
local meta = {__index=methods, __tostring=function(v) return digits[v] end}
local function numberText(x)
	if digits[x] then return digits[x] end
	if type(x) == "string" then
		-- Wasmoon would truncate the string at the first NUL.
		assert(not string.find(x, "\0", 1, true), "decimal() 数字字符串不能包含 NUL")
		return x
	end
	assert(type(x) == "number", "decimal() 需要数字或数字字符串")
	if math.type(x) == "integer" then return tostring(x) end
	return floatText(x)
end
local function exact(s)
	local x = setmetatable({}, meta)
	digits[x] = s
	return x
end
local function decimal(x)
	if digits[x] then return x end
	return exact(calculate("value", numberText(x), ""))
end
for _, op in ipairs({"plus", "minus", "times", "div", "eq", "lt", "gt", "toFixed"}) do
	methods[op] = function(a,b)
		local result = calculate(op, numberText(a), numberText(b))
		if type(result) == "boolean" or op == "toFixed" then return result end
		assert(result ~= "Infinity" and result ~= "-Infinity" and result ~= "NaN", "运算结果不是有限数字")
		return exact(result)
	end
end
meta.__add, meta.__sub, meta.__mul, meta.__div = methods.plus, methods.minus, methods.times, methods.div
meta.__lt = methods.lt
meta.__le = function(a,b) return not methods.gt(a,b) end
meta.__eq = function(a, b)
	-- Lua invokes __eq for comparisons with unrelated tables, including null.
	if not digits[a] or not digits[b] then return false end
	return methods.eq(a, b)
end
meta.__unm = function(a) return methods.minus(0,a) end
`;
