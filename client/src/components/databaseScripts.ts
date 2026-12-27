import {parse, stringify} from "lossless-json";
import {uniqueFieldNames} from "../../../shared/databaseFieldNames.ts";
import type {LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import type {DatabaseCell, DatabaseRow} from "../../../shared/databaseManager.ts";
import {runScript} from "./jsonEditor/scriptEngine.ts";
import {batchSource} from "./jsonEditor/databaseBatch.ts";
import type {Script} from "./jsonEditor/scriptFavorites.ts";

export type Mode = "filter" | "transform";
export type Rule = Script & {mode: Mode; index: number; typed: boolean};
export type Field = {name: string; type: string};
export type Values = Map<DatabaseRow, string | null>;
export type Evaluation = {values: Values; logs: string[]; scope?: ReadonlySet<DatabaseRow>};
export type Evaluated = Rule & {source: readonly DatabaseRow[]; evaluation: Evaluation};
export type ScriptRun = {source: readonly DatabaseRow[]; rules: Evaluated[]; candidates: readonly DatabaseRow[]};

export function sameScriptRun(previous: ScriptRun, source: readonly DatabaseRow[], rules: Evaluated[], candidates: readonly DatabaseRow[]) {
	return previous.source === source && previous.rules === rules &&
		(previous.candidates === candidates || (previous.candidates.length === candidates.length &&
			previous.candidates.every((row, index) => row === candidates[index])));
}

export function fieldsFor(columns: readonly {filterName?: string; mysqlType?: string}[]) {
	const names = uniqueFieldNames(columns.map(c => c.filterName ?? ""));
	return columns.map(({mysqlType}, i) => {
		const name = names[i];
		return {name, type: /^[a-z]+/i.exec(mysqlType?.trim() ?? "")?.[0].toLowerCase() ?? "unknown"};
	});
}

export function isNumericField(type:string) {
	return /^(tinyint|smallint|mediumint|int|integer|bigint|year|decimal|numeric|float|double|real)$/.test(type);
}

// Construct JSON tokens without routing DECIMAL, BIGINT or nested JSON through Number.
export function databaseToken(value: string | null, type: string, target: "export" | "script" = "export") {
	if (value === null) return "null";
	if (type === "json") {
		JSON.parse(value); // syntax only
		return value;
	}
	if (isNumericField(type)) {
		// JSON numbers cannot carry MySQL ZEROFILL padding. Keep raw text and untouched exports intact.
		const token = target === "script" ? value.replace(/^(-?)0+(?=\d)/, "$1") : value;
		if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(token)) return token;
	}
	return JSON.stringify(value);
}

// Scripts can read any column through row/rawRow. Resolve only rows in the
// active scope, keeping grid object identity and the original preview intact.
export async function loadScriptTexts(rows: readonly DatabaseRow[], signal: AbortSignal, load: LoadDatabaseCellText,
	scope?: ReadonlySet<DatabaseRow>) {
	const ids = new Set<string>();
	for (const row of rows) {
		if (scope && !scope.has(row)) continue;
		for (const cell of row.cells) {
			if (!cell || typeof cell !== "object" || cell.kind !== "truncated") continue;
			if (!cell.textId) throw Error("长文本缺少读取标识，请刷新数据后重试");
			ids.add(cell.textId);
		}
	}
	const texts = new Map<string,string>();
	const pending = [...ids];
	for (let i=0; i<pending.length; i+=6) {
		signal.throwIfAborted();
		await Promise.all(pending.slice(i,i+6).map(async id => {
			const response = await load(id,signal);
			signal.throwIfAborted();
			if (!response.success) throw Error("无法读取脚本所需的长文本：" + response.message);
			texts.set(id,response.result.text);
		}));
	}
	return texts;
}

export function scriptText(value:DatabaseCell, texts?:ReadonlyMap<string,string>) {
	if (typeof value === "string") return value;
	if (value?.kind !== "truncated") return null;
	const text = value.textId ? texts?.get(value.textId) : undefined;
	if (text === undefined) throw Error("无法读取脚本所需的长文本，请刷新数据后重试");
	return text;
}

function isBinary(cell:DatabaseCell) {
	return typeof cell === "object" && cell?.kind === "binary";
}

// Send large strings once in rawRow. Each runtime fills the matching slots before
// evaluation. Large JSON documents are decoded from the same text in the worker.
export function* batchInputs(rows: readonly DatabaseRow[], fields: Field[], rule: Rule, scope?: ReadonlySet<DatabaseRow>, baseIndex = 0, texts?: ReadonlyMap<string,string>, allowOpaqueBatch = false) {
	const {index, typed} = rule;
	const column = fields[index].name;
	const types = JSON.stringify(Object.fromEntries(fields.map(f => [f.name, f.type])));
	const keys = fields.map(f => JSON.stringify(f.name));
	let included: DatabaseRow[] = [];
	let records: string[] = [];
	let length = 0;
	for (const [offset,row] of rows.entries()) {
		if (scope && !scope.has(row)) continue;
		if (isBinary(row.cells[index])) continue;
		const raw = fields.map((_, i) => scriptText(row.cells[i],texts));
		const textKeys:string[] = [];
		const jsonKeys:string[] = [];
		let reused = 0;
		const encoded = raw.map((item, i) => {
			if (item !== null && item.length >= 64 * 1024 && (!typed || !isNumericField(fields[i].type))) {
				if (typed && fields[i].type === "json") {
					try { JSON.parse(item); } // Keep invalid cells isolated as for short JSON.
					catch { return i === index ? undefined : "null"; }
					jsonKeys.push(fields[i].name);
				} else textKeys.push(fields[i].name);
				reused += item.length * (i === index ? 3 : 1);
				return "null";
			}
			try { return typed ? databaseToken(item, fields[i].type, "script") : JSON.stringify(item); }
			catch { return i === index ? undefined : "null"; }
		});
		if (encoded[index] === undefined) continue;
		const rowText = "{" + keys.map((key,i) => key + ":" + encoded[i]).join(",") + "}";
		const meta = JSON.stringify({raw:textKeys.includes(column) || jsonKeys.includes(column) ? null : raw[index],
			textKeys:textKeys.length ? textKeys : undefined, jsonKeys:jsonKeys.length ? jsonKeys : undefined,
			rawRow:Object.fromEntries(fields.map((f,i) => [f.name,raw[i]])),
			index:offset + baseIndex, column, columnType:fields[index].type, typed});
		const json = meta.slice(0,-1) + ',"types":' + types + ',"data":' + encoded[index] + ',"row":' + rowText + "}";
		// PHP cannot decode some JSON object keys. Decode each record inside its own try/catch.
		const record = rule.language === "php" ? JSON.stringify(json) : json;
		// Keep the same per-batch budget for the expanded values seen by scripts.
		const cost = record.length + reused;
		if (records.length && length + cost > 3 * 1024 * 1024) {
			yield {included, source:"[" + records.join(",") + "]"};
			included = [];
			records = [];
			length = 0;
		}
		records.push(record);
		length += cost;
		included.push(row);
	}
	if (!allowOpaqueBatch && (scope?.size ?? rows.length) && !included.length && rows.every(row => typeof row.cells[index] === "object" && row.cells[index] !== null))
		throw Error("当前列没有可处理的完整值，二进制内容不支持直接运行脚本");
	yield {included, source:"[" + records.join(",") + "]"};
}

// JS/TS workers snapshot each return value while still inside that row's try/catch.
// Only the resulting JSON text crosses the batch boundary, so getters and toJSON
// cannot run a second time or affect another row.
export function batchTokens(result: string, count: number): (string | undefined)[] {
	const items = parse(result);
	if (!Array.isArray(items) || items.length !== count) throw Error("脚本返回的行数不匹配");
	return items.map(item => item?.ok !== true ? undefined :
		typeof item.literal === "string" ? item.literal : stringify(item.value));
}

export function decodeBatch(result: string, included: DatabaseRow[], mode: Mode): Values {
	const items = batchTokens(result, included.length);
	const values: Values = new Map();
	items.forEach((token, i) => {
		if (token === undefined) return;
		values.set(included[i], mode === "filter" || token === "null" ? null : token.startsWith('"') ? JSON.parse(token) : token);
	});
	return values;
}

export async function evaluate(rows: readonly DatabaseRow[], fields: Field[], rule: Rule, signal: AbortSignal, load: LoadDatabaseCellText, scope?: ReadonlySet<DatabaseRow>): Promise<Evaluation> {
	const texts = await loadScriptTexts(rows,signal,load,scope);
	const code = batchSource(rule.language, rule.code, rule.mode);
	const values:Values = new Map();
	const logs:string[] = [];
	for (const {included,source} of batchInputs(rows,fields,rule,scope,0,texts)) {
		signal.throwIfAborted();
		const result = await runScript(rule.language,code,source,signal);
		for (const [row,value] of decodeBatch(result.result,included,rule.mode)) values.set(row,value);
		logs.push(...result.logs.slice(0,100-logs.length));
	}
	return {values, logs, scope};
}

// An applied rule already passed validation. On an opaque page the missing
// entries hide filtered rows or leave transformed cells at their original value.
export async function refreshEvaluation(rows: readonly DatabaseRow[], fields: Field[], rule: Rule, signal: AbortSignal,
	load: LoadDatabaseCellText, scope?: ReadonlySet<DatabaseRow>): Promise<Evaluation> {
	signal.throwIfAborted();
	if (rows.every(row => (scope && !scope.has(row)) || isBinary(row.cells[rule.index]))) {
		return {values:new Map(),logs:[],scope};
	}
	return evaluate(rows,fields,rule,signal,load,scope);
}

export function passingRows(rows: readonly DatabaseRow[], rules: Evaluated[]) {
	const filters = rules.filter(r => r.mode === "filter");
	return new Set(rows.filter(row => filters.every(r => r.evaluation.values.has(row))));
}

export function needsRun(rule:Evaluated, source:readonly DatabaseRow[], scope:ReadonlySet<DatabaseRow>) {
	const covered = rule.evaluation.scope;
	if (rule.source !== source) return true;
	if (covered) for (const row of scope) if (!covered.has(row)) return true;
	return false;
}
