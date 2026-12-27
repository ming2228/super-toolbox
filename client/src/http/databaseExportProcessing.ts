import type {DatabaseCell, DatabaseRow} from "../../../shared/databaseManager.ts";
import type {LoadDatabaseCellText} from "../components/DatabaseCellPreview.tsx";
import {batchInputs, batchTokens, databaseToken, loadScriptTexts, scriptText, type Evaluation, type Rule, type Values} from "../components/databaseScripts.ts";
import {batchSource} from "../components/jsonEditor/databaseBatch.ts";
import {runScript} from "../components/jsonEditor/scriptEngine.ts";
import type {ExportPlan} from "./databaseExport.ts";

export type Batch = {id:number; offset:number; rows:(string|null)[][]};

// The exporter carries binary bytes as 0x-prefixed hex. Mirror query_cell's
// strict UTF-8 decoding (including BOM) and the table browser's size-only cells
// for scripts, while retaining the exact wire text for untransformed output.
const binaryTypes = new Set(["binary","varbinary","tinyblob","blob","mediumblob","longblob","bit","geometry"]);
const utf8 = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
function binaryCell(hex:string, query:boolean):DatabaseCell {
	if (!hex.startsWith("0x") || hex.length % 2 || /[^0-9a-fA-F]/.test(hex.slice(2))) {
		throw Error("二进制字段编码无效，已停止导出以避免数据损坏");
	}
	const length = (hex.length - 2) / 2;
	if (query) {
		const bytes = new Uint8Array(length);
		for (let i=0; i<length; i++) bytes[i] = parseInt(hex.slice(i*2+2,i*2+4),16);
		try { return utf8.decode(bytes); } catch { /* Keep opaque bytes out of scripts. */ }
	}
	return {kind:"binary",bytes:String(length)};
}

// Preserve original column positions and query indexes even after another predicate removed rows.
export async function processExportBatch(batch:Batch, plan:ExportPlan, signal:AbortSignal, execute = runScript) {
	const binary = plan.fields.flatMap(({type},i) => binaryTypes.has(type) ? [i] : []);
	const originals = new Map<DatabaseRow,(string|null)[]>();
	const rows: DatabaseRow[] = batch.rows.map(cells => {
		if (!binary.length) return {cells};
		const row:DatabaseRow = {cells:cells.slice()};
		for (const i of binary) {
			const value = cells[i];
			if (value !== null) row.cells[i] = binaryCell(value,plan.source === "query");
		}
		originals.set(row,cells);
		return row;
	});
	const {result,filterErrors,transformErrors} = await processRows(rows,batch.offset,plan,signal,execute,{originals});
	return {id:batch.id,rows:result,filterErrors,transformErrors};
}

// The dialog previews the active rule together with all enabled filters. Other
// transformations cannot affect it because every rule reads the original row.
export async function previewExportRule(rows: readonly DatabaseRow[], offset:number, plan:ExportPlan, rule:Rule,
	signal:AbortSignal, load:LoadDatabaseCellText, execute = runScript):Promise<Evaluation> {
	const texts = await loadScriptTexts(rows,signal,load);
	const logs:string[] = [];
	const columns = plan.columns.map(column => ({
		...column,
		selected:rule.mode === "transform" && column.index === rule.index,
		filter:rule.mode === "filter" && column.index === rule.index ? rule : column.filter,
		transform:rule.mode === "transform" && column.index === rule.index ? rule : undefined
	}));
	const {scope,result,opaque} = await processRows(rows,offset,{...plan,columns},signal,async (...args) => {
		const response = await execute(...args);
		logs.push(...response.logs.slice(0,100-logs.length));
		return response;
	},{texts,rule});
	const values:Values = new Map();
	let i=0;
	for (const row of scope) {
		const token = result[i++][0];
		if (opaque.has(row)) continue;
		values.set(row,rule.mode === "filter" || token === "null" ? null : token.startsWith('"') ? JSON.parse(token) : token);
	}
	return {values,logs,scope:rule.mode === "transform" ? scope : undefined};
}

async function processRows(rows:readonly DatabaseRow[], offset:number, plan:ExportPlan, signal:AbortSignal,
	execute:typeof runScript, {texts,rule:previewRule,originals}:{
		texts?:ReadonlyMap<string,string>;rule?:Rule;originals?:ReadonlyMap<DatabaseRow,(string|null)[]>
	}) {
	const {columns, fields} = plan;
	const scope = new Set(rows);
	const filterFailures = new Set<DatabaseRow>();
	const opaque = new Set<DatabaseRow>();
	let transformErrors = 0;

	async function run(rule:Rule) {
		const output = new Map<DatabaseRow,string>();
		if (!scope.size && rule !== previewRule) return output;
		const code = batchSource(rule.language, rule.code, rule.mode, true);
		for (const {included,source} of batchInputs(rows, fields, rule, scope, offset, texts, true)) {
			signal.throwIfAborted();
			// Also validate the edited script when earlier filters removed the entire page.
			if (!included.length && rule !== previewRule) continue;
			const items = batchTokens((await execute(rule.language, code, source, signal)).result, included.length);
			items.forEach((literal,i) => {
				if (literal !== undefined) output.set(included[i], literal);
			});
		}
		return output;
	}

	for (const {filter} of columns) {
		if (!filter) continue;
		const values = await run(filter);
		for (const row of scope) {
			if (!values.has(row)) {
				filterFailures.add(row);
				if (plan.discardFilterErrors) scope.delete(row);
			} else if (values.get(row) !== "true") scope.delete(row);
		}
	}
	const result = Array.from(scope, ():string[] => []);
	for (const {index, selected, transform} of columns) {
		if (!selected) continue;
		const values = transform && await run(transform);
		let i = 0;
		for (const row of scope) {
			let token = values?.get(row);
			if (values && token === undefined) {
				transformErrors++;
				if (!plan.keepTransformErrors) token = databaseToken(null, fields[index].type);
			}
			if (token === undefined) {
				const cell = row.cells[index];
				let original = originals?.get(row)?.[index];
				if (original === undefined) {
					original = scriptText(cell,texts);
					if (previewRule && typeof cell === "object" && cell?.kind === "binary") opaque.add(row);
					if (previewRule && original !== null && binaryTypes.has(fields[index].type)) {
						original = "0x" + Array.from(new TextEncoder().encode(original),b=>b.toString(16).padStart(2,"0")).join("").toUpperCase();
					}
				}
				token = databaseToken(original,fields[index].type);
			}
			result[i++].push(token);
		}
	}
	return {scope, result, opaque, filterErrors:filterFailures.size, transformErrors};
}
