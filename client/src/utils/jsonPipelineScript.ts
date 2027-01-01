import type {PipelineSpec} from "./jsonPipeline.ts";

// Normalize sort keys before JSON serialization, using the same policy for
// the sample and the full document. Unsupported values sort last.
export const sortKeyGuard = {
	js:'if (typeof x !== "string" && typeof x !== "bigint" && !Number.isFinite(x) && !(Decimal.isDecimal(x) && x.isFinite())) x = null',
	python:'if type(x) not in (int,float,Decimal,str) or (isinstance(x,(float,Decimal)) and not Decimal(x).is_finite()): x = None',
	ruby:'x = nil unless x.is_a?(String) || x.is_a?(Integer) || ((x.is_a?(BigDecimal) || x.is_a?(Float)) && x.finite?)',
	php:'if (!is_string($x) && !is_int($x) && !(is_float($x) && is_finite($x)) && !($x instanceof ExactDecimal)) $x = null;'
};

// Every sandbox receives [originalIndex, key, value] rows as JSON. Never
// interpolate user data into executable source or round numbers in the host.
export function pipelineScript(spec:PipelineSpec, object:boolean, length:number, transform:boolean) {
	const {lang,filter,sort} = spec;
	const args = object ? "key,value" : "item,index,length";
	const jsArgs = object ? "k,v" : "v,i," + length;
	switch (lang) {
		// Keep the sandbox transport batch out of the row script scope.
		case "javascript":
		case "typescript":
			if (transform) return `const change = ((data) => function change(${args}) {
${spec.transform}
})();
return data.map(([i,k,v]) => {
	const x = change(${jsArgs})
	if (x === undefined || typeof x === "function" || typeof x === "symbol" || typeof x?.then === "function")
		throw Error("转换脚本需要同步返回 JSON 值")
	return x
})`;
			return `const keep = ((data) => function keep(${args}) {
${filter || "return true"}
})();
const field = ((data) => function field(${args}) {
${sort || "return null"}
})();
return data.map(([i,k,v]) => {
	const ok = keep(${jsArgs})
	if (typeof ok !== "boolean") throw Error("过滤脚本必须返回布尔值")
	let x = ok ? field(${jsArgs}) : null
	${sortKeyGuard.js}
	return [ok, x]
})`;
		case "lua": {
			const values = object ? "r[2],r[3]" : "r[3],r[1]," + length;
			if (transform) return `local function change(${args},data)
${spec.transform}
end
local out = array()
for i,r in ipairs(data) do
	local x = change(${values})
	assert(x ~= nil, "转换脚本需要返回 JSON 值")
	out[i] = x
end
return out`;
			return `local function keep(${args},data)
${filter || "return true"}
end
local function field(${args},data)
${sort || "return null"}
end
local out = array()
for i,r in ipairs(data) do
	local ok = keep(${values})
	assert(type(ok) == "boolean", "过滤脚本必须返回布尔值")
	local k = null
	if ok then k = field(${values}) end
	if type(k) == "number" and not (math.abs(k) < math.huge) then k = null end
	out[i] = array{ok,k or null}
end
return out`;
		}
		case "python":
			if (transform) return `change = _script_function("change(${args})", ${JSON.stringify(spec.transform)})
return [change(${jsArgs}) for i,k,v in data]`;
			return `keep = _script_function("keep(${args})", ${JSON.stringify(filter || "return True")})
field = _script_function("field(${args})", ${JSON.stringify(sort || "return None")})
out = []
for i,k,v in data:
    ok = keep(${jsArgs})
    if type(ok) is not bool: raise ValueError("过滤脚本必须返回布尔值")
    x = field(${jsArgs}) if ok else None
    ${sortKeyGuard.python}
    out.append([ok, x])
return out`;
		case "ruby":
			if (transform) return `def change(${args})
${spec.transform}
end
return data.map { |i,k,v| change(${jsArgs}) }`;
			return `def keep(${args})
${filter || "return true"}
end
def field(${args})
${sort || "return nil"}
end
return data.map do |i,k,v|
	ok = keep(${jsArgs})
	raise "过滤脚本必须返回布尔值" unless ok == true || ok == false
	x = ok ? field(${jsArgs}) : nil
	${sortKeyGuard.ruby}
	[ok, x]
end`;
		case "php": {
			const params = args.split(",").map(name => "$"+name).join(",");
			const values = object ? "$r[1],$r[2]" : "$r[2],$r[0]," + length;
			if (transform) return `$change = function(${params}) {
${spec.transform}
};
$out = [];
foreach ($data as $r) $out[] = $change(${values});
return $out;`;
			return `$keep = function(${params}) {
${filter || "return true;"}
};
$field = function(${params}) {
${sort || "return null;"}
};
$out = [];
foreach ($data as $r) {
	$ok = $keep(${values});
	if (!is_bool($ok)) throw new Exception("过滤脚本必须返回布尔值");
	$x = $ok ? $field(${values}) : null;
	${sortKeyGuard.php}
	$out[] = [$ok, $x];
}
return $out;`;
		}
	}
}
