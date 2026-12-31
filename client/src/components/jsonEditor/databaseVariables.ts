import {isLosslessNumber, stringify} from "lossless-json";
import type {DatabaseRow} from "../../../../shared/databaseManager.ts";
import {batchInputs, isNumericField, type Field, type Mode} from "../databaseScripts.ts";
import type {Language} from "./scriptEngine.ts";
import {parseDatabaseJson, restoreJson} from "./databaseJson.ts";

export const variables = ["data","raw","row","rawRow","index","column","columnType"] as const;
export const crossFieldFilter = 'return row.shop_name?.includes("深圳") && raw !== null && decimal(raw).gt(100);';
export type Variable = typeof variables[number];
export type Context = {
	language:Language; mode:Mode; exportOffset?:number; typed:boolean; fields:Field[]; index:number;
	rows:readonly DatabaseRow[]; scope:ReadonlySet<DatabaseRow>;
};
const descriptions:Record<Variable,string> = {
	data:"当前单元格的输入值。自动映射会解析 JSON 和数字，日期时间保留字符串。切换到原始值时与 raw 相同。",
	raw:"当前单元格的原始文本或空值。即使开启自动映射，也保留数字的小数位和 JSON 原文。",
	row:"当前行的所有字段。与 data 使用同一种映射方式，可跨列判断或组合字段。读取的是转换前的数据。",
	rawRow:"当前行的所有原始值。字段值为字符串或空值，不受自动映射和其他列的脚本转换影响。",
	index:"本页原始行下标，从 0 开始。过滤不会改变下标，翻页后从 0 重新计数。",
	column:"当前列的字段名或查询别名，可用于从 row 和 rawRow 动态取值。重名字段按顺序追加 #2、#3。",
	columnType:"当前列的 MySQL 类型名称，使用小写，不包含长度、精度和 unsigned。类型未知时为 unknown。"
};
export function variableName(name:Variable,language:Language) {
	return language === "php" ? "$" + name : name;
}

// Use the same wire representation as the script worker, without loading any optional runtimes.
function sample(ctx:Context) {
	const {rows,index,mode,scope,fields,language,typed} = ctx;
	const available = rows.filter(r => (mode === "filter" || scope.has(r)) && !r.cells.some(c => typeof c === "object" && c?.kind === "truncated"));
	const row = available.find(r => typeof r.cells[index] === "string" && r.cells[index] !== "")
		?? available.find(r => typeof r.cells[index] === "string" || r.cells[index] === null);
	if (!row) return;
	const [batch] = batchInputs(rows,fields,{mode,index,language,typed,code:""},new Set([row]),ctx.exportOffset);
	const [record] = parseDatabaseJson(batch.source) as (string | Record<Variable,unknown>)[];
	if (!record) return;
	const values = (typeof record === "string" ? parseDatabaseJson(record) : record) as Record<Variable,unknown> & {
		textKeys?:string[]; row:Record<string,unknown>; rawRow:Record<string,unknown>
	};
	restoreJson(values,parseDatabaseJson);
	for (const key of values.textKeys ?? []) {
		values.row[key] = values.rawRow[key];
		if (key === values.column) values.raw = values.data = values.row[key];
	}
	return {values, offset:rows.indexOf(row)};
}

function typeOf(value:unknown, language:Language, sql:string) {
	const js = language === "javascript" || language === "typescript";
	if (value === undefined) return "无样本";
	if (value === null) return language === "python" ? "None" : language === "ruby" ? "nil" : "null";
	if (typeof value === "string") return language === "python" ? "str" : language === "ruby" ? "String" : "string";
	if (typeof value === "boolean") return language === "python" || language === "php" ? "bool" : "boolean";
	if (isLosslessNumber(value)) {
		const decimal = /^(decimal|numeric)$/.test(sql);
		const fractional = /[.eE]/.test(value.value);
		const floating = /^(float|real|double)$/.test(sql);
		const unsafe = !Number.isSafeInteger(Number(value.value));
		if (js && floating && unsafe && Number.isInteger(Number(value.value))) return "Decimal";
		if (language === "php") return floating ? "float" :
			decimal || fractional || Number(value.value) > 2147483647 || Number(value.value) < -2147483648 ? "ExactDecimal" : "int";
		if (language === "python") return floating ? "float" : decimal || fractional ? "Decimal" : "int";
		if (language === "ruby") return floating ? "Float" : decimal || fractional ? "BigDecimal" : "Integer";
		if (decimal || sql === "bigint" || (!floating && !fractional && unsafe))
			return js ? decimal ? "Decimal" : "bigint" : "decimal";
		if (!floating && fractional && !value.toString().match(/^-?\d+\.0+$/) && (Number(value.value).toString() !== value.value))
			return js ? "number / Decimal" : "number / decimal";
		return "number";
	}
	if (language === "lua") return "table";
	if (Array.isArray(value)) return language === "python" ? "list" : language === "php" ? "array" : "Array";
	return js ? "Object" : language === "python" ? "dict" : language === "ruby" ? "Hash" : "stdClass";
}

export function variableInfo(ctx:Context, name:Variable) {
	const current = sample(ctx);
	const field = ctx.fields[ctx.index];
	const value = name === "column" ? field.name : name === "columnType" ? field.type : current?.values[name];
	const rawType = name === "data" && ctx.typed ? field.type : "";
	const text = stringify(value,null,2) ?? "";
	return {
		title:variableName(name,ctx.language), description:name === "index" && ctx.exportOffset !== undefined ? "导出查询中的原始行下标，从 0 开始。过滤和翻页不会重置下标。" : descriptions[name],
		type:typeOf(value,ctx.language,rawType), offset:current?.offset,
		text:text.length > 4000 ? text.slice(0,4000) + "\n…（样本已截断）" : text,
		examples:examples(ctx,name,current?.values.data)
	};
}

// Names originate in SQL aliases and JSON keys. Quote them as literals, never as executable fragments.
function literal(s:string, language:Language) {
	if (language === "lua") return '"' + s.replace(/[\x00-\x1f"\\]/g,ch => "\\"+String(ch.charCodeAt(0)).padStart(3,"0")) + '"';
	if (language === "php" || language === "ruby") return "'" + s.replace(/['\\]/g,ch => "\\"+ch) + "'";
	return JSON.stringify(s);
}

function examples(ctx:Context, name:Variable, data:unknown) {
	const {language,fields,index,mode,typed} = ctx;
	const field = fields[index];
	const filter = mode === "filter";
	const js = language === "javascript" || language === "typescript";
	const php = language === "php", lua = language === "lua", py = language === "python", ruby = language === "ruby";
	const v = variableName(name,language);
	const q = (s:string) => literal(s,language);
	const access = (target:string,key:string) => php ? target+"->{"+key+"}" : target+"["+key+"]";
	const nonNull = (x:string) => py ? x+" is not None" : ruby ? "!"+x+".nil?" : x+(lua ? " ~= null" : " !== null");
	const eq = js || php ? " === " : " == ";
	const contains = (x:string) => js ? x+'?.includes("完成")' : php ? 'str_contains('+x+', "完成")' :
		lua ? 'string.find('+x+', "完成", 1, true) ~= nil' : py ? '"完成" in '+x : x+'.include?("完成")';
	const list:{title:string;code:string}[] = [];
	function add(title:string,expr:string) {
		list.push({title:ctx.exportOffset === undefined ? title : title.replace("本页","查询结果"),code:"return "+expr+(js || php ? ";" : "")});
	}
	if (name === "index") {
		add(filter ? "只保留本页前 100 行" : "显示从 1 开始的本页序号",filter ? v+" < 100" : v+" + 1");
		add(filter ? "保留本页第 1、3、5 … 行" : "每 10 行一组，从 0 开始",filter ? v+" % 2"+eq+"0" :
			js ? "Math.floor(index / 10)" : php ? "intdiv($index, 10)" : ruby ? "index / 10" : "index // 10");
	} else if (name === "column" || name === "columnType") {
		const byName = name === "column";
		const key = byName ? field.name : field.type;
		add(filter ? "匹配当前"+(byName ? "字段名" : "字段类型") : "显示"+(byName ? "字段名" : "字段类型"),filter ? v+eq+q(key) : v);
		if (byName) {
			const expression = access(variableName("row",language),v);
			add("按列名读取当前行"+(filter ? "并排除空值" : ""),filter ? nonNull(expression) : expression);
		} else add(filter ? "仅保留 JSON 类型" : "显示大写类型名",filter ? v+eq+'"json"' :
			js ? v+".toUpperCase()" : php ? "strtoupper($columnType)" : lua ? "string.upper(columnType)" : py ? v+".upper()" : v+".upcase");
	} else if (name === "row" || name === "rawRow") {
		const current = access(v,variableName("column",language));
		const other = fields.find((_,i) => i !== index);
		const ref = access(v,q((other ?? field).name));
		add(filter ? "排除当前字段为空的行" : "按当前列名读取值", filter ? nonNull(current) : current);
		add(filter ? "检查指定字段是否有值" : "按字段名取值",filter ? nonNull(ref) : ref);
		if (filter && other) add("两个字段均有值",nonNull(current)+(lua || py ? " and " : " && ")+nonNull(ref));
	} else {
		const mapped = name === "data" && typed;
		const numeric = mapped && isNumericField(field.type);
		const date = /^(date|datetime|timestamp)$/.test(field.type);
		const array = Array.isArray(data);
		const key = data && typeof data === "object" && !isLosslessNumber(data) ? Object.keys(data)[0] : undefined;
		if (mapped && field.type === "json" && key !== undefined && key.length <= 100) {
			const member = array ? v+"["+(lua ? "1" : "0")+"]" : access(v,q(key));
			const memberValue = (data as Record<string,unknown>)[key];
			if (filter && typeof memberValue === "string") add("筛选属性中包含指定文本的记录",contains(member));
			add((array ? "读取首个数组元素" : "提取样本中的属性")+(filter ? "并检查是否有值" : ""),filter ?
				lua ? member+" ~= nil and "+nonNull(member) : js ? member+" != null" : nonNull(member) : member);
		} else if (numeric) {
			const exact = /^(decimal|numeric)$/.test(field.type);
			const floating = /^(float|real|double)$/.test(field.type);
			if (filter) add("筛选大于零的值",lua && (exact || field.type === "bigint") ? "data:gt(0)" :
				js && floating ? "raw !== null && decimal(raw).gt(0)" : js && exact ? "data.gt(0)" : php ? "(float)(string)$data > 0" : "data > 0");
			else add("数值加一",lua && (exact || field.type === "bigint") ? "data:plus(1)" :
				js && floating ? "decimal(raw).plus(1)" : js && exact ? "data.plus(1)" : js && field.type === "bigint" ? "data + 1n" :
				php && (exact || field.type === "bigint" || field.type === "int" || field.type === "integer") ? "decimal((string)$data)->add(1)" : v+" + 1");
		} else if (!mapped || typeof data === "string" || date) {
			if (filter) add("包含指定文本，按需替换关键词",contains(v));
			else add(date ? "提取日期" : "去除首尾空白",date ?
				js ? v+".slice(0, 10)" : php ? "substr("+v+", 0, 10)" : lua ? "string.sub("+v+", 1, 10)" : py ? v+"[:10]" : v+"[0, 10]" :
				js ? v+".trim()" : php ? "trim("+v+")" : lua ? 'string.match('+v+', "^%s*(.-)%s*$")' : py ? v+".strip()" : v+".strip");
		}
		add(filter ? "排除空值" : "直接返回当前值",filter ? nonNull(v) : v);
		if (filter) add("仅保留空值",py ? v+" is None" : ruby ? v+".nil?" : v+eq+"null");
		else add("标记是否有值",nonNull(v));
	}
	return list;
}

// Keep hover samples local and bounded. Skip incomplete records instead of
// fetching truncated cells or treating them as SQL NULL.
export function databaseHintSamples(ctx:Context) {
	const result:Record<string,unknown[]>={};
	let budget=32768;
	for(const [offset,row] of ctx.rows.slice(0,128).entries()) {
		if(ctx.mode!=="filter" && !ctx.scope.has(row)) continue;
		if(row.cells.some(cell=>cell!==null && typeof cell==="object")) continue;
		const size=row.cells.reduce<number>((total,cell)=>total+(typeof cell==="string"?cell.length:1),0);
		if(size>budget) continue;
		try {
			const record=sample({...ctx,rows:[row],exportOffset:(ctx.exportOffset??0)+offset});
			if(!record) continue;
			for(const key of variables) (result[key]??=[]).push(record.values[key]);
			budget-=size;
			if(result.data.length>=32 || !budget) break;
		} catch { /* Non-mappable cells cannot provide a reliable example. */ }
	}
	return result;
}
