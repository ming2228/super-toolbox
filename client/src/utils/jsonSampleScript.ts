import type {PipelineSpec} from "./jsonPipeline.ts";

// One row per attempt. [true,false] is an ordinary filter miss, [false,null]
// is a caught exception. Keep both stop conditions inside the sandbox loop.
export function sampleScript(spec:PipelineSpec,stage:"filter"|"sort"|"transform",
	object:boolean,length:number,quota:number,errorBudget:number):string {
	if(![length,quota,errorBudget].every(n=>Number.isSafeInteger(n) && n>=0)) throw Error("无效的预览范围");
	if(!quota || !errorBudget) throw Error("预览额度已用完");
	const code=spec[stage];
	if(code.length>256*1024) throw Error("脚本最多 256K 字符");
	const filter=stage==="filter", sort=stage==="sort";
	const args=object?"key,value":"item,index,length";
	const values=object?"k,v":"v,i,"+length;
	switch(spec.lang) {
		// Keep the sandbox transport batch out of the row script scope.
		case "javascript":
		case "typescript":
			return `const sample = ((data) => function sample(${args}) {
${code}
})();
const out = []
let hits = 0, errors = 0
for (const [i,k,v] of data) {
	try {
		let x = sample(${values})
		${filter?'if (typeof x !== "boolean") throw Error("过滤脚本必须返回布尔值")':
			sort?'if (typeof x !== "string" && typeof x !== "bigint" && !Number.isFinite(x) && !Decimal.isDecimal(x)) x = null':
			'if (typeof x?.then === "function" || JSON.stringify(x) === undefined) throw Error("无效的转换结果")'}
		out.push([true,x])
		${filter?"if (x) ":""}hits++
	} catch (err) {
		if (err instanceof Error && err.name === "InternalError" && /out of memory|interrupted/i.test(err.message)) throw err
		out.push([false,null])
		errors++
	}
	if (hits >= ${quota} || errors >= ${errorBudget}) break
}
return out`;
		case "lua":
			return `-- json sample
local function sample(${args},data)
${code}
end
return _sampleRows(function(r) return sample(${object?"r[2],r[3]":"r[3],r[1],"+length}) end, "${stage}", ${quota}, ${errorBudget})`;
		case "python":
			return `sample = _script_function("sample(${args})", ${JSON.stringify(code)})
out = []
hits = errors = 0
for i,k,v in data:
    try:
        x = sample(${values})
        ${filter?'if type(x) is not bool: raise ValueError("过滤脚本必须返回布尔值")':
			sort?'if type(x) not in (int,float,Decimal,str) or (isinstance(x,(float,Decimal)) and not Decimal(x).is_finite()): x = None':
			'_dump(x)'}
        out.append([True,x])
        ${filter?"if x: ":""}hits += 1
    except MemoryError:
        raise
    except Exception:
        out.append([False,None])
        errors += 1
    if hits >= ${quota} or errors >= ${errorBudget}: break
return out`;
		case "ruby":
			return `def sample(${args})
${code}
end
out = []
hits = errors = 0
data.each do |i,k,v|
	begin
		x = sample(${values})
		${filter?'raise "过滤脚本必须返回布尔值" unless x.equal?(true) || x.equal?(false)':
			sort?'x = nil unless x.is_a?(String) || x.is_a?(Integer) || ((x.is_a?(BigDecimal) || x.is_a?(Float)) && x.finite?)':
			'JSON.generate(x)'}
		out << [true,x]
		hits += 1${filter?" if x":""}
	rescue StandardError
		out << [false,nil]
		errors += 1
	end
	break if hits >= ${quota} || errors >= ${errorBudget}
end
return out`;
		case "php":
			return `$sample = function(${args.split(",").map(s=>"$"+s).join(",")}) {
${code}
};
$out = [];
$hits = $errors = 0;
foreach ($data as $r) {
	try {
		$x = $sample(${object?"$r[1],$r[2]":"$r[2],$r[0],"+length});
		${filter?'if (!is_bool($x)) throw new Exception("过滤脚本必须返回布尔值");':
			sort?'if (!is_string($x) && !is_int($x) && !(is_float($x) && is_finite($x)) && !($x instanceof ExactDecimal)) $x = null;':
			'json_encode_exact($x);'}
		$out[] = [true,$x];
		${filter?"if ($x) ":""}$hits++;
	} catch (Throwable $e) {
		$out[] = [false,null];
		$errors++;
	}
	if ($hits >= ${quota} || $errors >= ${errorBudget}) break;
}
return $out;`;
	}
}
