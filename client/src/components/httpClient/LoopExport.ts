import {isLosslessNumber} from "lossless-json";
import {exactJson} from "../../utils/exactJson.ts";
import {BlobReader, BlobWriter, TextReader, ZipWriter} from "@zip.js/zip.js";
import type {LoopResult, LoopResultsPage} from "../../../../shared/httpClientLoop.ts";
import {loopAssertionLabel} from "./LoopState.ts";

const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

export function loopExportPaths(input: string) {
	const paths = [...new Set(input.split(/[,，\n]/).map(s => s.trim()).filter(Boolean))];
	validatePaths(paths);
	return paths;
}

function validatePaths(paths: string[]) {
	for (const path of paths) {
		if (!path.startsWith("$")) throw new Error(`路径必须以 $ 开头：${path}。例如 $.id 或 $[0].id，根数组直接填 $。`);
		// Allow a field immediately after an index, e.g. $[0]result.list[0]a.
		const normalized = path.replace(/\](?=[\p{L}\p{N}_$-])/gu, "].");
		if (path.length > 1024 || !/^\$(?:\.[\p{L}\p{N}_$-]+|\[\d+\])*$/u.test(normalized)) {
			throw new Error("无效的响应字段路径：" + path);
		}
	}
}

function lookup(root: unknown, path: string) {
	let value = root;
	for (const key of path.slice(1).match(/[\p{L}\p{N}_$-]+/gu) ?? []) {
		if (!value || typeof value !== "object" || isLosslessNumber(value) || !Object.hasOwn(value, key)) return undefined;
		value = (value as Record<string, unknown>)[key];
	}
	return value;
}

function project(item: unknown, fields: string[]) {
	if (!fields.length) return item;
	if (fields.length === 1) return lookup(item, fields[0]) ?? null;
	return Object.fromEntries(fields.map(path => [path, lookup(item, path) ?? null]));
}

function extract(root: unknown, path: string) {
	const value = lookup(root, path);
	return typeof value === "string" ? value : exactJson.stringify(value) ?? "提取失败";
}

function values(row: LoopResult, paths: string[], includeBody: boolean) {
	const response = row.response ?? row.partialResponse;
	const body = response?.body ?? "";
	let parsed: unknown;
	let warning = "";
	if (paths.length) {
		try {
			parsed = exactJson.parse(body);
			if (response?.truncated ?? row.truncated) {
				parsed = undefined;
				warning = "响应已截断";
			}
		}
		catch { warning = body ? "响应不是有效 JSON" : "无响应正文"; }
	}
	return [
		row.iteration, new Date(row.startedAt).toISOString(), row.durationMs, row.status ?? "",
		({finished:"完成", error:"错误", stopped:"终止", running:"执行中"})[row.state],
		loopAssertionLabel(row.assertionStatus), row.error ?? "", row.truncated || response?.truncated ? "是" : "否",
		JSON.stringify(row.variables), JSON.stringify(row.postVariables),
		...paths.map(path => extract(parsed, path)), ...(paths.length ? [warning] : []), ...(includeBody ? [body] : [])
	];
}

function column(index: number) {
	if (index >= 16384) throw new Error("超过 Excel 列数限制，请减少字段或取消导出正文");
	let name = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
	return name;
}

// Inline strings keep untrusted response text and formula-like values literal.
function cell(index: number, row: number, value: string | number) {
	const ref = column(index) + row;
	if (typeof value === "number") return `<c r="${ref}"><v>${value}</v></c>`;
	const text = value.replace(/_x[\da-f]{4}_/gi, s => "_x005F_" + s.slice(1))
		.replace(/[\u0000-\u0008\u000b-\u000d\u000e-\u001f\ufffe\uffff]/g, s => "_x" + s.charCodeAt(0).toString(16).padStart(4, "0") + "_")
		.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

type BodyRow = Pick<LoopResult,"iteration"|"state"|"response"|"partialResponse"|"truncated">;
type Gap = {first:number;last:number};

export async function exportGaps(runId:string, count:number, snapshot:LoopResultsPage | {runId:string;total:number;gaps:Gap[]},
	readPage:(page:number)=>Promise<LoopResultsPage>,signal:AbortSignal):Promise<Gap[]> {
	const invalid = () => new Error("循环结果已变化，请刷新重试");
	if(snapshot.runId!==runId || snapshot.total<count)throw invalid();
	if("gaps" in snapshot) {
		let end=0;
		for(const {first,last} of snapshot.gaps) {
			if(!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first<=end||last<first)throw invalid();
			end=last;
		}
		return snapshot.gaps;
	}
	// Legacy servers sort summaries by iteration. If the Nth key is N, no earlier key is missing.
	if(snapshot.rows[0]?.iteration===count)return [];
	const gaps:Gap[]=[];
	let seen=0,last=0;
	for(let page=1;seen<count;page++){
		signal.throwIfAborted();
		const result=await readPage(page);
		if(result.runId!==runId||result.page!==page||!result.rows.length)throw invalid();
		for(const row of result.rows){
			// Inserting an earlier completion may shift a previously read row onto the next page.
			if(row.iteration<=last)continue;
			if(row.iteration>last+1)gaps.push({first:last+1,last:row.iteration-1});
			last=row.iteration;
			if(++seen===count)break;
		}
	}
	return gaps;
}

export interface LoopExportSource<Row extends BodyRow = LoopResult> {
	gaps?: Gap[];
	count: number;
	read: (iteration: number) => Promise<Row>;
	progress: (done: number) => void;
	signal: AbortSignal;
}

async function* batches<Row extends BodyRow>({count, read, progress, signal, gaps=[]}: LoopExportSource<Row>) {
	if (!Number.isSafeInteger(count) || count < 1) throw new Error("暂无已结束的轮次");
	let iteration = 0, gap = 0;
	for (let start = 1; start <= count; start += 4) {
		signal.throwIfAborted();
		const ids = Array.from({length: Math.min(4, count - start + 1)}, () => {
			iteration++;
			while (gaps[gap]?.first === iteration) iteration = gaps[gap++].last + 1;
			return iteration;
		});
		const batch = await Promise.all(ids.map(id => read(id)));
		signal.throwIfAborted();
		batch.forEach((row, i) => {
			if (row.iteration !== ids[i] || row.state === "running") throw new Error(`第 ${ids[i]} 轮结果尚不可用，请刷新重试`);
		});
		yield batch;
		progress(start + batch.length - 1);
	}
	signal.throwIfAborted();
}

export type JsonMode = "body" | "fields" | "merge";

export async function loopJson(options: LoopExportSource<BodyRow> & {
	mode: JsonMode; paths: string[]; itemPaths?: string[]; pretty: boolean; skipFailed: boolean;
}) {
	const {mode, paths, pretty, skipFailed} = options;
	if (mode !== "body") validatePaths(paths);
	if (mode === "merge") validatePaths(options.itemPaths ?? []);
	if (mode === "fields" && !paths.length) throw new Error("请至少输入一个响应字段路径");
	if (mode === "merge" && paths.length !== 1) throw new Error("请输入一个数组路径，根数组使用 $");
	const fields = mode === "fields" ? paths : mode === "merge" ? options.itemPaths ?? [] : [];
	const parts: BlobPart[] = ["["];
	let size = 0, skipped = 0;
	for await (const batch of batches(options)) {
		const lines: string[] = [];
		for (const row of batch) {
			if (skipFailed && row.state !== "finished") {
				skipped++;
				continue;
			}
			const response = row.response ?? row.partialResponse;
			const prefix = `第 ${row.iteration} 轮`;
			let body: unknown;
			if (response?.truncated ?? row.truncated) {
				if (!fields.length) throw new Error(prefix + "响应已截断，无法完整导出");
			} else {
				try { body = exactJson.parse(response?.body ?? ""); }
				catch {
					if (!fields.length) throw new Error(prefix + "响应为空或不是有效 JSON");
				}
			}
			let items = [body];
			if (mode === "merge") {
				const list = lookup(body, paths[0]);
				if (Array.isArray(list)) items = list;
				else if (fields.length) items = [undefined]; // 无法确定元素数时，保留该轮的一条空记录
				else throw new Error(`${prefix}的 ${paths[0]} 不是数组，请检查路径`);
			}
			for (const item of items) {
				const value = project(item, fields);
				const json = exactJson.stringify(value, null, pretty ? 2 : 0);
				if (json === undefined) throw new Error(prefix + "响应无法序列化");
				lines.push((size++ ? "," : "") + (pretty ? "\n  " + json.replaceAll("\n", "\n  ") : json));
			}
		}
		parts.push(new Blob(lines));
	}
	if (skipped === options.count) throw new Error("所有轮次均已跳过，没有可导出的响应");
	parts.push(pretty && size ? "\n]" : "]");
	return {blob: new Blob(parts, {type: "application/json"}), size, skipped};
}

export async function loopWorkbook(options: LoopExportSource & {paths: string[]; includeBody: boolean}) {
	const {count, paths, includeBody, signal} = options;
	validatePaths(paths);
	if (!Number.isSafeInteger(count) || count < 1 || count > 1048575) throw new Error("Excel 导出需要 1 至 1048575 条结果");
	const headers = ["轮次", "开始时间 (UTC)", "耗时 (ms)", "HTTP 状态", "状态", "断言", "错误", "结果已截断",
		"发送前变量", "后置变量", ...paths, ...(paths.length ? ["提取提示"] : []), ...(includeBody ? ["响应正文"] : [])];
	const continuations = new Map<string, number>();
	const rows: Blob[] = [];
	let number = 1;
	for await (const batch of batches(options)) {
		rows.push(new Blob(batch.map(row => {
			const cells = new Map<number, string>();
			number++;
			values(row, paths, includeBody).forEach((value, index) => {
				let target = index;
				let part = 1;
				// Allocate extra columns only when needed, preserving one row per iteration.
				while (typeof value === "string" && value.length > 32767) {
					const end = /[\ud800-\udbff]/.test(value[32766]) ? 32766 : 32767;
					cells.set(target, cell(target, number, value.slice(0, end)));
					value = value.slice(end);
					const key = index + ":" + ++part;
					if (!continuations.has(key)) continuations.set(key, headers.push(headers[index] + "（续 " + part + "）") - 1);
					target = continuations.get(key)!;
				}
				cells.set(target, cell(target, number, value));
			});
			return `<row r="${number}">${[...cells.keys()].sort((a,b) => a-b).map(key => cells.get(key)).join("")}</row>`;
		})));
	}

	const sheet = new Blob([
		xml, `<worksheet xmlns="${spreadsheet}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
		<cols><col min="1" max="1" width="8" customWidth="1"/><col min="2" max="2" width="28" customWidth="1"/><col min="3" max="8" width="15" customWidth="1"/><col min="9" max="${headers.length}" width="30" customWidth="1"/></cols>
		<sheetData><row r="1">${headers.map((h,i) => cell(i, 1, h)).join("")}</row>`, ...rows,
		`</sheetData><autoFilter ref="A1:${column(headers.length - 1)}${count + 1}"/></worksheet>`
	]);
	return packageSheet(sheet, "循环结果", signal);
}

export function textWorkbook(rows: string[][]) {
	if (!rows.length || rows.length > 1048576) throw new Error("Excel 行数超出限制");
	const parts = rows.map((row, i) => {
		if (row.some(value => value.length > 32767)) throw new Error("单元格超过 Excel 长度限制，请导出 JSON");
		return `<row r="${i + 1}">${row.map((value, j) => cell(j, i + 1, value)).join("")}</row>`;
	});
	const sheet = new Blob([xml, `<worksheet xmlns="${spreadsheet}"><sheetData>`, ...parts, "</sheetData></worksheet>"]);
	return packageSheet(sheet, "表格");
}

async function packageSheet(sheet: Blob, title: "循环结果" | "表格", signal?: AbortSignal) {
	const zip = new ZipWriter(new BlobWriter(mime), {useWebWorkers: false, signal});
	const relation = (type: string, target: string) => new TextReader(xml +
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationships}/${type}" Target="${target}"/></Relationships>`);
	await zip.add("[Content_Types].xml", new TextReader(xml + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
		<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
		<Override PartName="/xl/workbook.xml" ContentType="${mime}.main+xml"/>
		<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`));
	await zip.add("_rels/.rels", relation("officeDocument", "xl/workbook.xml"));
	await zip.add("xl/workbook.xml", new TextReader(xml + `<workbook xmlns="${spreadsheet}" xmlns:r="${relationships}"><sheets><sheet name="${title}" sheetId="1" r:id="rId1"/></sheets></workbook>`));
	await zip.add("xl/_rels/workbook.xml.rels", relation("worksheet", "worksheets/sheet1.xml"));
	await zip.add("xl/worksheets/sheet1.xml", new BlobReader(sheet));
	return zip.close();
}
