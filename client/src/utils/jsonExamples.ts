import type {Language} from "../components/jsonEditor/scriptEngine.ts";
import {sampleDocument} from "./jsonExampleSample.ts";

export type ExampleStage="filter"|"sort"|"transform";
export type Variable="item"|"index"|"length"|"key"|"value";
export type Example={group:string;title:string;code:string;variable:Variable};

// Document keys and values are data, including in languages with interpolated strings.
function short(text:string) {
	return text.length<=96 && !/[\x00-\x1f\ud800-\udfff]/u.test(text);
}
function literal(text:string,lang:Language) {
	const s=JSON.stringify(text);
	if(lang==="php") return s.replaceAll("$","\\$");
	if(lang==="ruby") return s.replaceAll("#","\\#");
	return s;
}

export function documentExamples(text:string,lang:Language,stage:ExampleStage) {
	const {object,keys,fields}=sampleDocument(text);
	const examples:Example[]=[];
	const py=lang==="python", lua=lang==="lua", ruby=lang==="ruby", php=lang==="php";
	const js=lang==="javascript"||lang==="typescript";
	const prefix=php?"$":"";
	const base=object?"value":"item";
	const root=prefix+base;
	const eq=js||php?"===":"==";
	const and=py||lua?" and ":" && ";
	const nil=py?"None":ruby?"nil":"null";
	const quote=(s:string)=>literal(s,lang);
	const common="常用示例";
	function add(variable:Variable,group:string,title:string,expr:string) {
		examples.push({variable,group,title,code:"return "+expr+(php?";":"")});
	}
	if(object) {
		if(stage==="sort") {
			add("key",common,"按键名排序",prefix+"key");
			return examples;
		}
		if(stage==="filter") {
			for(const key of keys.filter(short)) add("key","键名","保留键 "+quote(key),prefix+"key "+eq+" "+quote(key));
		} else add("key",common,"将值替换为键名",prefix+"key");
	} else {
		if(stage==="filter") {
			add("index",common,"保留前 10 项",prefix+"index < 10");
			add("length",common,"保留最后 10 项",prefix+"index >= "+prefix+"length - 10");
			add("index",common,"每 10 项取一项",prefix+"index % 10 "+eq+" 0");
		} else {
			add("index",common,stage==="sort"?"按原始位置排序":"生成从 1 开始的序号",prefix+"index"+(stage==="sort"?"":" + 1"));
			if(stage==="transform") add("length",common,"计算到末尾的剩余项数",prefix+"length - "+prefix+"index - 1");
			else add("length",common,"按原始位置倒序",prefix+"length - "+prefix+"index");
		}
	}
	if(stage==="transform") add(base,common,"保留原值",root);
	const numbers=new Map<string,{expr:string;check:string}>();
	const selected:string[]=[];
	for(const {path,values,array} of fields) {
		if(path.some(k=>!short(k))) continue;
		let x=root;
		const guards:string[]=[];
		// Prefer the index engine's supported paths for ordinary array records.
		const direct=stage!=="transform" && !object && path.length===1 && !fields.some(f=>!f.path.length);
		for(const key of path) {
			const q=quote(key);
			const simple=/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key);
			if(direct && !py && (!php || simple)) {
				x+=php?"->"+key:js&&simple?"."+key:"["+q+"]";
				continue;
			}
			if(js) x+=simple?"?."+key:"?.["+q+"]";
			if(php) x+="->{"+q+"}";
			if(py) x="("+x+".get("+q+") if isinstance("+x+", dict) else None)";
			if(ruby) x="("+x+".is_a?(Hash) ? "+x+"["+q+"] : nil)";
			if(lua) {
				guards.push('type('+x+') == "table"');
				x+="["+q+"]";
			}
		}
		if(php && x.includes("->{")) x="("+x+" ?? null)";
		const guard=guards.length?guards.join(and)+and:"";
		const field=path.map(k=>k||'""').join(".")||root;
		const num=values.find(v=>typeof v==="number");
		const str=values.find(v=>typeof v==="string" && v.length>0);
		const bool=values.find(v=>typeof v==="boolean");
		const group=array?"数组字段":num!==undefined?"数值字段":str!==undefined||values.includes("")?"字符串字段":"其他字段";
		const safe=lua && guard ? "("+guard+x+")":x;
		const get=js?"("+x+" ?? null)":lua && guard?"(function() if "+guard.slice(0,-and.length)+" and "+x+" ~= nil then return "+x+" end return null end)()":x;
		const size=py?"len("+x+")":lua?"#"+x:php?"count("+x+")":x+".length";
		const isArray=py?"isinstance("+x+", list)":lua?'type('+x+') == "table"':php?"is_array("+x+")":ruby?x+".is_a?(Array)":"Array.isArray("+x+")";
		const isNum=py?"type("+x+") in (int, float, Decimal)":lua?'type('+x+') == "number"':php?"(is_int("+x+") || "+x+" instanceof ExactDecimal)":ruby?x+".is_a?(Numeric)":'typeof '+x+' === "number"';
		const numeric=js?'('+isNum+' || Decimal.isDecimal('+x+'))':lua?'('+isNum+' or (type('+x+') == "table" and type('+x+'.eq) == "function"))':isNum;
		if(stage==="filter") {
			if(array) add(base,group,field+" 非空",guard+isArray+and+size+" > 0");
			if(num!==undefined) {
				const min=Math.min(...values.filter(v=>typeof v==="number"));
				function compare(n:number,greater:boolean) {
					const op=greater?" > ":" "+eq+" ";
					const q=quote(String(n));
					if(py) return isNum+and+x+op+"Decimal("+q+")";
					if(php) return isNum+and+"(string)decimal("+x+")->sub("+q+")"+(greater?" > 0":' === "0"');
					if(js||lua) {
						if(Number.isInteger(n) && !greater) return x+op+n;
						if(Number.isInteger(n) && values.every(Number.isInteger)) return isNum+and+x+op+n;
						return numeric+and+"decimal("+x+")"+(lua?":":".")+(greater?"gt":"eq")+"("+q+")";
					}
					return isNum+and+x+op+"BigDecimal("+q+")";
				}
				add(base,group,field+" 等于 "+num,guard+compare(num,false));
				add(base,group,field+" 大于 "+min,guard+compare(min,true));
			}
			if(typeof str==="string") {
				if(short(str)) {
					const s=quote(str);
					add(base,group,field+" 等于 "+s,guard+x+" "+eq+" "+s);
				}
				const start=Array.from(str).slice(0,6).join("");
				const part=quote(start);
				const contains=py?"isinstance("+x+", str) and "+part+" in "+x:
					lua?'type('+x+') == "string" and string.find('+x+", "+part+", 1, true) ~= nil":
					php?"is_string("+x+") && str_contains("+x+", "+part+")":
					ruby?x+".is_a?(String) && "+x+".include?("+part+")":'typeof '+x+' === "string" && '+x+".includes("+part+")";
				if(short(start)) add(base,group,field+" 包含 "+part,guard+contains);
			}
			if(values.includes("")) add(base,group,field+" 为空字符串",guard+x+" "+eq+' ""');
			if(bool!==undefined) add(base,group,field+" 为 "+bool,guard+x+" "+eq+" "+(py?(bool?"True":"False"):bool));
			if(values.includes(null)) add(base,group,field+" 为空",guard+x+" "+eq+" "+nil);
		}
		if(array && stage!=="filter") {
			const cond=guard+isArray;
			add(base,group,field+" 的长度",py?size+" if "+cond+" else 0":lua?cond+" and "+size+" or 0":cond+" ? "+size+" : 0");
		}
		if(stage==="sort" && (num!==undefined||str!==undefined||values.includes(""))) add(base,group,"按 "+field+" 排序",safe);
		if(stage==="transform" && path.length) {
			add(base,group,"提取 "+field,get);
			if(path.length===1 && selected.length<3) selected.push(get);
			if(num!==undefined && !lua) {
				const string=py?"str("+x+")":php?"(string)"+x:ruby?x+".to_s":"String("+x+")";
				const check=guard+numeric;
				add(base,group,field+" 转为字符串",py?string+" if "+check+" else None":check+" ? "+string+" : "+nil);
			}
		}
		if(num!==undefined && path.length===1) numbers.set(path[0],{expr:x,check:guard+numeric});
	}
	if(stage==="transform" && selected.length>1) {
		add(base,common,"将前 "+selected.length+" 个字段提取为数组",lua?"array{"+selected.join(", ")+"}":"["+selected.join(", ")+"]");
	}
	if(stage!=="filter" && numbers.has("price") && numbers.has("quantity")) {
		const a=numbers.get("price")!, b=numbers.get("quantity")!;
		const cond=a.check+and+b.check;
		const product=php?"decimal("+a.expr+")->mul("+b.expr+")":lua?"decimal("+a.expr+"):times("+b.expr+")":js?"decimal("+a.expr+").times("+b.expr+")":a.expr+" * "+b.expr;
		add(base,common,"计算 price × quantity",py?product+" if "+cond+" else None":lua?cond+" and "+product+" or null":cond+" ? "+product+" : "+nil);
	}
	if(!examples.some(e=>e.variable===base)) {
		if(stage==="filter") add(base,common,"保留非空值",root+(lua?" ~= ":js||php?" !== ":" != ")+nil);
		if(stage==="sort") add(base,common,"按元素本身排序（数字或字符串）",root);
	}
	return examples;
}
