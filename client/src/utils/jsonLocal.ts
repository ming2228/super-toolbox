import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex} from "@noble/hashes/utils.js";
import {apiUrl,canUseLocalExports} from "../http/apiBase.ts";
import http from "../http/defaultInstance.ts";
import type {JsonEditorFile} from "./jsonFile.ts";
import {measureMembers} from "./jsonMetrics.ts";
import {scan} from "./jsonCompute.ts";
import {pipelineIndex,releasePipelineFile,recoverPipelineFiles} from "./jsonPipelineIndex.ts";
import {MiB,pageThreshold,type PageIndex} from "./jsonPages.ts";
import {randomId} from "./randomId.ts";
import {deleteHandle,listHandles,LocalConflict,readChange,saveHandle,verifyHandle,
	type LocalRow,type LocalMeta} from "./jsonLocalDb.ts";
import {restorePart,updatePart,type LocalChange} from "./jsonLocalPatch.ts";

type Entry = {
	row:LocalRow;
	local:NonNullable<JsonEditorFile["local"]>;
	blob?:Blob;
	replacement?:Blob;
	cleanSnapshot?:WeakRef<Blob>;
	source?:string;
	persisted?:LocalMeta;
	writePermission?:"granted" | "denied";
	memory?:Map<number,LocalChange | null>;
	pending?:Promise<unknown>;
	// Session edits must leave the persisted byte index and its fingerprint intact.
	metrics?:[number,number][];
};

const entries = new Map<string,Entry>();
// Delayed autosaves must never route a deleted local draft to cloud storage.
const removedIds = new Set<string>();
const base = apiUrl("/jsonEditor/local");
const endpoint = (id:string) => base + "/files/" + encodeURIComponent(id);
const picker = () => (window as Window & {
	showOpenFilePicker?:(options:object)=>Promise<FileSystemFileHandle[]>
}).showOpenFilePicker;
export const canPickLocal = () => canUseLocalExports() || !!picker();
export const isLocalId = (id:string) => entries.has(id) || removedIds.has(id);

function entry(id:string) {
	const item = entries.get(id);
	if (!item) throw new Error("本地文件记录不存在");
	return item;
}

function notify(id:string,message:string,removed = false) {
	window.dispatchEvent(new CustomEvent("json-local-change",{detail:{id,message,removed}}));
}

export class SourceChanged extends Error {
	constructor() { super("源文件已变化，请重新读取"); }
}

function result<T>(response:AppClient.Result<T>) {
	if (!response.success && response.code === 409 && response.message?.includes("源文件")) throw new SourceChanged();
	if (!response.success) throw new Error(response.message || "本地文件操作失败");
	return response.result;
}

function fileOf({row,local,metrics}:Entry,content = ""):JsonEditorFile {
	const {id,name,meta:{index,updatedAt,bytes,version}} = row;
	return {
		id,name,local,content,bytes,updatedAt,textVersion:String(version),
		large:index && {parts:index.ranges.length,array:index.array,object:index.object,metrics:metrics ?? index.metrics,bytes,revision:version}
	};
}

export async function listLocal() {
	void recoverPipelineFiles();
	const native = canUseLocalExports();
	const rows = native ? result(await http.get<LocalRow[]>(base + "/files")) :
		await listHandles().catch(() => [] as LocalRow[]);
	for (const row of rows) {
		if (row.meta && !isLocalId(row.id)) entries.set(row.id,{row,local:native ? "disk" : "handle"});
	}
	return Array.from(entries.values(),item => fileOf(item)).sort((a,b) => b.updatedAt-a.updatedAt);
}

export async function verifyLocal(id:string):Promise<void> {
	const item = entry(id);
	await queue(item,() => verifyRecord(item));
}

async function verifyRecord(item:Entry) {
	const {row} = item;
	if (item.local === "disk") {
		const rows = result(await http.get<LocalRow[]>(base + "/files"));
		if (rows.find(current => current.id === row.id)?.revision !== row.revision) throw new LocalConflict();
	} else if (row.handle && row.revision) await verifyHandle(row);
}

async function discard(item:Entry) {
	const {id,handle} = item.row;
	if (item.local === "disk") {
		result(await http.delete(endpoint(id) + "?revision=" + item.row.revision));
	} else if (handle && item.row.revision) await deleteHandle(item.row);
	entries.delete(id);
	if (item.blob) releasePipelineFile(item.blob);
	removedIds.add(id);
}

function queue<T>(item:Entry,run:()=>Promise<T>) {
	const next = (item.pending ?? Promise.resolve()).then(() => {
		entry(item.row.id);
		return run();
	});
	item.pending = next.catch(() => {});
	return next;
}

export async function removeLocal(id:string) {
	const item = entry(id);
	await queue(item,() => discard(item));
}

async function missing(item:Entry):Promise<never> {
	const {id} = item.row;
	if (localDirty(id)) {
		if (item.source === undefined || !item.memory?.has(0))
			throw new Error("无法读取源文件，已保留未保存修改，请恢复原文件或读取权限后重试");
		const blob = new Blob([item.source]);
		await discard(item);
		item.row = {...item.row,handle:undefined,revision:0,size:blob.size};
		item.local = "memory";
		item.blob = blob;
		item.persisted = undefined;
		removedIds.delete(id);
		entries.set(id,item);
		notify(id,"无法读取原文件，修改仅保留在内存，请重新打开该记录并导出");
		throw new Error("原文件不可用，已转为内存草稿");
	}
	const message = "文件不存在或未获读取授权，已移除本地记录";
	await discard(item);
	notify(item.row.id,message,true);
	throw new Error(message);
}

// Files can be replaced while retaining their size and modification time.
async function digest(blob:Blob) {
	const hash = sha256.create();
	for (let offset=0;offset<blob.size;offset+=MiB) {
		hash.update(new Uint8Array(await blob.slice(offset,offset+MiB).arrayBuffer()));
	}
	return bytesToHex(hash.digest());
}

async function browserSource(item:Entry,authorize = false,refresh = false) {
	const {handle,size,mtime} = item.row;
	if (!handle) return item.blob!;
	try {
		if (authorize && "requestPermission" in handle && typeof handle.requestPermission === "function") {
			const state = await handle.requestPermission({mode:"read"});
			if (state !== "granted") return missing(item);
		}
		const file = await handle.getFile();
		if (!refresh && (file.size !== size || file.lastModified !== mtime)) throw new SourceChanged();
		return file;
	} catch (error) {
		if (authorize && error instanceof DOMException && ["NotAllowedError","NotFoundError"].includes(error.name))
			return missing(item);
		throw error;
	}
}

async function diskBytes(item:Entry,start:number,end:number,opening = false) {
	const bytes = new Uint8Array(end-start);
	for (let offset=start; offset<end; offset+=8*MiB) {
		const length = Math.min(end-offset,8*MiB);
		const response = await http.get<{data:string;readOnly?:boolean}>(endpoint(item.row.id) + "/read",{offset,length});
		if (opening && !response.success && response.code === 404) return missing(item);
		const block = result(response);
		if (opening) item.row.readOnly = block.readOnly;
		const data = atob(block.data);
		if (data.length !== length) throw new Error("源文件读取不完整");
		for (let i=0;i<length;i++) bytes[offset-start+i] = data.charCodeAt(i);
	}
	return bytes.buffer;
}

async function sourcePart(item:Entry,part:number,opening = false) {
	const {meta} = item.row;
	const size = item.replacement?.size ?? item.row.size;
	const range = meta.index ? meta.index.ranges[part] : part === 0 ? [0,size] : undefined;
	if (!range) throw new Error("无效的本地文件分块");
	if (!meta.index && !opening && item.source !== undefined) return item.source;
	const [start,end] = range;
	const data = item.replacement ? await item.replacement.slice(start,end).arrayBuffer() : item.local === "disk" ? await diskBytes(item,start,end,opening) :
		await (await browserSource(item)).slice(start,end).arrayBuffer();
	const text = new TextDecoder("utf-8",{fatal:true,ignoreBOM:start>0}).decode(data);
	if (!meta.index) item.source = text;
	return text;
}

async function changeOf(item:Entry,part:number) {
	if (item.row.meta.changed && !item.row.meta.changed.includes(part)) return null;
	return loadChange(item,part);
}

async function loadChange(item:Entry,part:number) {
	const {id,handle,revision} = item.row;
	if (item.memory?.has(part)) return item.memory.get(part)!;
	if (item.local === "disk") {
		const url = endpoint(id) + "/changes/" + part;
		return result(await http.get<{change:LocalChange | null}>(url)).change;
	}
	return handle && revision ? await readChange(id,part) ?? null : null;
}

async function persist(item:Entry,row:LocalRow,clearChanges = false) {
	if (item.local === "disk") {
		const {revision} = result(await http.put<{revision:number}>(endpoint(row.id),
			{meta:row.meta,revision:row.revision}));
		item.row = {...row,revision};
		return;
	}
	if (item.local === "handle") {
		try {
			await saveHandle(row,clearChanges);
			item.row = {...row,revision:row.revision+1};
			return;
		} catch (error) {
			if (error instanceof LocalConflict) throw error;
			item.local = "memory";
			notify(row.id,"IndexedDB 空间不足或写入失败，本次文件记录和偏好仅保留在内存");
		}
	}
	item.row = row;
}

export async function readLocal(id:string,part:number) {
	const item = entry(id);
	await item.pending;
	return restorePart(await sourcePart(item,part),await changeOf(item,part));
}

// File-backed slices can become unreadable after an external save. Use this
// only to compute a new document, never as a persistent undo snapshot.
export async function localPipelineBlob(id:string,signal:AbortSignal,revision:number):Promise<Blob|undefined> {
	signal.throwIfAborted();
	const item = entry(id);
	if (item.local === "disk") return;
	return queue(item,async () => {
		signal.throwIfAborted();
		const {meta} = item.row;
		if (meta.version !== revision) throw new LocalConflict();
		const index = meta.index;
		// A raw, oversized member may be forwarded to the result via Blob.slice.
		// Keep that path independent of the lifetime of a mutable source File.
		if (!index || !(index.array || index.object) || !meta.changed || item.replacement) return;
		const source = await browserSource(item);
		signal.throwIfAborted();
		// Validated page ranges exclude the separating comma. Keep that byte
		// inside a run, but reconstruct separators at edits and legacy gaps.
		// The outer delimiters still drop any BOM and whitespace around the root.
		const parts:BlobPart[] = [index.array ? "[" : "{"];
		const changed = new Set(meta.changed);
		function append(blob:Blob) {
			if (parts.length > 1) parts.push(",");
			parts.push(blob);
		}
		let run = 0, previous = 0;
		for (let part=0; part<index.ranges.length; part++) {
			const [start,end] = index.ranges[part];
			if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
				start <= previous || end <= start || end >= source.size) throw new SourceChanged();
			const edited = changed.delete(part);
			if (run && (edited || start !== previous+1)) {
				append(source.slice(run,previous));
				run = 0;
			}
			if (edited) {
				const change = await loadChange(item,part);
				signal.throwIfAborted();
				if (!change) throw Error("找不到本地修改记录，已停止生成脚本输入");
				// Read from the same File snapshot as the unedited ranges.
				const original = change.snapshot ?? new TextDecoder("utf-8",{fatal:true,ignoreBOM:true})
					.decode(await source.slice(start,end).arrayBuffer());
				signal.throwIfAborted();
				append(new Blob([restorePart(original,change)]));
			} else if (!run) run = start;
			previous = end;
		}
		if (changed.size) throw Error("无效的本地文件分块");
		if (run) append(source.slice(run,previous));
		parts.push(index.array ? "]" : "}");
		return new Blob(parts);
	});
}

async function diskIndex(id:string) {
	return result(await http.get<PageIndex>(endpoint(id) + "/index",undefined,{timeout:0}));
}

// Never replace the stored ranges. Older native files can usually be recounted
// in place, with only changed blocks needing their text transferred to the UI.
export async function measureLocal(id:string,version:number) {
	const item = entry(id);
	await item.pending;
	const {index} = item.row.meta;
	if (!index || item.row.meta.version !== version) throw new LocalConflict();
	if (item.metrics) return item.metrics;
	const fresh = item.local === "disk" ? await diskIndex(id) : undefined;
	const compatible = fresh?.metrics?.length === index.ranges.length &&
		fresh.array === index.array && fresh.object === index.object && fresh.ranges.length === index.ranges.length &&
		index.ranges.every(([start,end],i) => start === fresh.ranges[i][0] && end === fresh.ranges[i][1]);
	const metrics:[number,number][] = compatible ? fresh.metrics!.slice() : [];
	if (compatible) {
		for await (const {part,text} of replacements(item)) metrics[part] = measureMembers(text);
	} else {
		for (let part=0;part<index.ranges.length;part++) metrics.push(measureMembers(await readLocal(id,part)));
	}
	if (item.row.meta.index !== index || item.row.meta.version !== version) throw new LocalConflict();
	item.metrics = metrics;
	return metrics;
}

async function checkWritePermission(item:Entry) {
	const handle = item.row.handle;
	if (!handle || !("queryPermission" in handle) || typeof handle.queryPermission !== "function") return;
	try {
		const state = await handle.queryPermission({mode:"readwrite"});
		if (state === "denied" || state === "granted") item.writePermission = state;
	} catch { /* Some providers only support requesting permission on save. */ }
}

export async function openLocal(id:string) {
	const item = entry(id);
	if (item.row.handle) {
		const file = await browserSource(item,true);
		// Establish a baseline when opening a legacy record without a digest.
		if (!item.row.digest || !item.row.meta.index) {
			const fingerprint = await digest(file);
			if (item.row.digest && item.row.digest !== fingerprint) throw new SourceChanged();
			item.row.digest = fingerprint;
		}
		await checkWritePermission(item);
	}
	if (item.row.meta.index) {
		if (item.local === "disk") await diskBytes(item,0,1,true);
		return fileOf(item);
	}
	await item.pending;
	return fileOf(item,restorePart(await sourcePart(item,0,true),await changeOf(item,0)));
}

export async function writeLocal(id:string,part:number,text:string,revision?:number) {
	const item = entry(id);
	return queue(item,async () => {
		const {row} = item;
		if (revision !== undefined && row.meta.version !== revision) throw new LocalConflict();
		const source = await sourcePart(item,part);
		const previous = await changeOf(item,part);
		const before = restorePart(source,previous);
		const change = updatePart(source,previous,text,before);
		if (change !== previous) {
			const delta = new Blob([text]).size - new Blob([before]).size;
			const meta = {...row.meta,updatedAt:Date.now(),version:row.meta.version+1,bytes:row.meta.bytes+delta};
			if (meta.changed) {
				const changed = new Set(meta.changed);
				if (change) changed.add(part);
				else changed.delete(part);
				meta.changed = [...changed];
			}
			const metrics = item.metrics ?? row.meta.index?.metrics;
			if (metrics) {
				item.metrics = metrics.slice();
				item.metrics[part] = measureMembers(text);
			}
			item.persisted ??= row.meta;
			(item.memory ??= new Map()).set(part,change);
			item.row = {...row,meta};
		}
		return fileOf(item,row.meta.index ? "" : text);
	});
}

export function getLocalPrefs(id:string):Record<string,unknown> {
	return {...entries.get(id)?.row.meta.prefs};
}

export async function setLocalPrefs(id:string,prefs:Record<string,unknown>) {
	const item = entry(id);
	await queue(item,async () => {
		const {row} = item;
		const merged = {...row.meta.prefs,...prefs};
		delete merged.undo;
		// A preference update must never checkpoint session-only edits.
		await persist(item,{...row,meta:{...(item.persisted ?? row.meta),prefs:merged}});
		if (item.persisted) item.row.meta = {...row.meta,prefs:merged};
	});
}

type Picked = Omit<LocalRow,"meta">;

async function register(selected:Picked,blob?:Blob) {
	const row:LocalRow = {...selected,meta:{prefs:{},updatedAt:Date.now(),bytes:selected.size,version:1,changed:[]}};
	const item:Entry = {row,blob:row.handle ? undefined : blob,local:row.handle ? "handle" : blob ? "memory" : "disk"};
	let text = "";
	if (row.size > pageThreshold) {
		row.meta.index = blob ? pipelineIndex.get(blob) ?? await scan(blob,new AbortController().signal,()=>{}) :
			await diskIndex(row.id);
	} else {
		text = await sourcePart(item,0);
		JSON.parse(text);
	}
	if (blob && row.handle) {
		row.digest = await digest(blob);
		await checkWritePermission(item);
	}
	await persist(item,row);
	entries.set(row.id,item);
	return fileOf(item,text);
}

export async function importLocal(blob:Blob,name:string) {
	return register({id:randomId(),name,size:blob.size,mtime:Date.now(),revision:0},blob);
}

export async function pickLocal():Promise<JsonEditorFile[]> {
	if (canUseLocalExports()) {
		const selected = result(await http.post<Picked | null>(base + "/pick",{}, {timeout:0}));
		if (!selected) return [];
		try { return [await register(selected)]; }
		catch (error) {
			await http.delete(endpoint(selected.id) + "?revision=" + selected.revision);
			throw error;
		}
	}
	const pick = picker();
	if (!pick) throw new Error("当前浏览器不支持文件句柄");
	try {
		const [handle] = await pick.call(window,{multiple:false,types:[{description:"JSON",accept:{"application/json":[".json"]}}]});
		if (!handle) return [];
		const file = await handle.getFile();
		return [await register({id:randomId(),name:file.name,size:file.size,mtime:file.lastModified,handle,revision:0},file)];
	} catch (error) {
		if (error instanceof DOMException && error.name === "AbortError") return [];
		throw error;
	}
}

// Only offer a recovery copy when the whole draft can be reconstructed
// without reading the changed file or using a different persisted revision.
export function cachedLocalDraft(id:string):string|undefined {
	const item=entries.get(id);
	if(!item || item.row.meta.index || item.source===undefined || !localDirty(id)) return;
	const patch=item.memory?.get(0);
	if(!patch && (!item.replacement || item.row.meta.changed?.length)) return;
	return restorePart(item.source,patch??null);
}

// Capture the actual edited page counts after flushing pending input. The
// React file list may still refer to the revision before that flush.
// A pristine in-memory import already owns all of the uploaded ranges.
export function pristineImport(id:string,revision:number) {
	const item=entries.get(id);
	if(!item?.blob || item.local!=="memory" || revision!==1 || item.row.meta.version!==revision ||
		!item.row.meta.index || localDirty(id)) return;
	return {blob:item.blob,ranges:item.row.meta.index.ranges};
}

export function localLayout(id:string) {
	return fileOf(entry(id)).large;
}

export function samePageLayout(a:JsonEditorFile["large"],b:JsonEditorFile["large"]) {
	if(!a || !b) return a===b;
	return a.array===b.array && a.object===b.object && a.parts===b.parts &&
		a.metrics?.length===a.parts && b.metrics?.length===b.parts &&
		a.metrics.every(([count],i)=>count===b.metrics![i][0]);
}

export function localDirty(id:string):boolean {
	const item = entries.get(id);
	if (!item) return false;
	if (item.replacement) return true;
	// Older persisted drafts may not have a changed-part list.
	const {changed,version} = item.row.meta;
	return changed ? changed.length > 0 : version > 1;
}

export function canSaveLocal(id:string):boolean {
	const item = entries.get(id);
	if (!item || item.row.readOnly || item.writePermission === "denied") return false;
	const {index} = item.row.meta;
	if (!item.replacement && index && !index.array && !index.object) return false;
	return item.local === "disk" || typeof item.row.handle?.createWritable === "function";
}

function denyWrite(item:Entry):never {
	item.writePermission = "denied";
	throw new Error("未获写入授权，仍可读取文件和导出修改");
}

export async function requestLocalWrite(id:string) {
	const item = entry(id);
	if (!canSaveLocal(id)) throw new Error("当前文件无法直接保存，请导出修改");
	if (item.local === "disk") return;
	const handle = item.row.handle!;
	if (item.writePermission === "granted") return;
	try {
		if ("requestPermission" in handle && typeof handle.requestPermission === "function" &&
			await handle.requestPermission({mode:"readwrite"}) !== "granted") denyWrite(item);
		item.writePermission = "granted";
	} catch (error) {
		if (error instanceof DOMException && ["NotAllowedError","SecurityError"].includes(error.name)) denyWrite(item);
		throw error;
	}
}

async function* replacements(item:Entry) {
	const {index,changed} = item.row.meta;
	const parts = changed ?? Array.from({length:index?.ranges.length ?? 1},(_,i)=>i);
	for (const part of [...parts].sort((a,b)=>a-b)) {
		const change = await changeOf(item,part);
		if (!change) {
			if (changed) throw new Error("找不到本地修改记录，已停止保存");
			continue;
		}
		yield {part,text:restorePart(await sourcePart(item,part),change)};
	}
}

// Blob slices keep untouched bytes, including punctuation, line endings and the UTF-8 BOM.
// Only the edited ranges are materialized as strings.
async function browserOutput(item:Entry,source:Blob) {
	const chunks:BlobPart[] = [];
	let offset = 0;
	for await (const {part,text} of replacements(item)) {
		const range = item.row.meta.index?.ranges[part];
		const start = range ? range[0] : source.size - new Blob([item.source!]).size;
		const end = range ? range[1] : source.size;
		if (start < offset || end < start || end > source.size) throw new Error("本地文件分块范围不正确");
		chunks.push(source.slice(offset,start),new Blob([text]));
		offset = end;
	}
	chunks.push(source.slice(offset));
	return new Blob(chunks);
}

async function replaceBrowserFile(item:Entry,blob:Blob) {
	const handle = item.row.handle!;
	const options = {mode:"exclusive",keepExistingData:false};
	const stream = await handle.createWritable(options);
	try {
		for (let start=0;start<blob.size;start+=8*MiB) await stream.write(blob.slice(start,start+8*MiB));
		await verifyRecord(item);
		const latest = await browserSource(item);
		if (item.row.digest && await digest(latest) !== item.row.digest) throw new SourceChanged();
		await stream.close();
	} catch (error) {
		await stream.abort().catch(()=>{});
		throw error;
	}
	return handle.getFile();
}

async function browserOriginal(item:Entry,refresh:boolean) {
	const {row} = item;
	const source = await browserSource(item,refresh,refresh);
	if (!refresh && row.digest && await digest(source) !== row.digest) throw new SourceChanged();
	let blob = refresh ? source : await browserOutput(item,item.replacement ?? source);
	if(!refresh && item.replacement) {
		const prefix=new Uint8Array(await source.slice(0,3).arrayBuffer());
		if(prefix[0]===239 && prefix[1]===187 && prefix[2]===191) blob=new Blob([prefix,blob]);
	}
	const index = blob.size > pageThreshold ? await scan(blob,new AbortController().signal,()=>{}) : undefined;
	const content = index ? "" : new TextDecoder("utf-8",{fatal:true}).decode(await blob.arrayBuffer());
	if (!index) JSON.parse(content);
	const prefs = {...row.meta.prefs};
	delete prefs.undo;
	const meta = {index,prefs,changed:[],version:row.meta.version+Number(refresh),updatedAt:Date.now(),bytes:blob.size};
	if (!refresh) await verifyRecord(item);
	const fingerprint = await digest(blob);
	const file = refresh ? source : await replaceBrowserFile(item,blob);
	if (file.size !== blob.size) throw new SourceChanged();
	const mtime = file instanceof File ? file.lastModified : row.mtime;
	await persist(item,{...row,size:blob.size,mtime,digest:fingerprint,meta},true);
	item.metrics = undefined;
	item.source = index ? undefined : content;
	return fileOf(item,content);
}

async function diskOriginal(item:Entry,refresh:boolean) {
	const {row} = item;
	const parts:{part:number;text:string}[] = [];
	const body = refresh ? {revision:row.revision} : {revision:row.revision,parts,meta:row.meta};
	if (!refresh && item.replacement) {
		const output=await browserOutput(item,item.replacement);
		const response=await http.post<LocalRow>(endpoint(row.id)+"/replace?revision="+row.revision,output,
			{timeout:0,adapter:"fetch",headers:{"Content-Type":"application/octet-stream"},fetchOptions:{redirect:"error"}});
		item.row=result(response);
		item.source=item.memory=item.persisted=item.metrics=item.replacement=undefined;
		return fileOf(item,item.row.meta.index ? "" : await sourcePart(item,0));
	}
	if (!refresh) {
		// Bound memory before accumulating more than the service can accept.
		let bytes = new Blob([JSON.stringify(body)]).size;
		for await (const replacement of replacements(item)) {
			bytes += new Blob([JSON.stringify(replacement)]).size + Number(parts.length > 0);
			if (bytes > 64*MiB) throw new Error("修改分块的保存请求超过 64 MiB，请导出文件");
			parts.push(replacement);
		}
	}
	const response = await http.post<LocalRow>(endpoint(row.id)+(refresh ? "/refresh" : "/save"),body,
		{timeout:0,adapter:"fetch",fetchOptions:{redirect:"error"}});
	if (refresh && !response.success && response.code === 404) return missing(item);
	if (!refresh && !response.success && response.code === 403) item.writePermission = "denied";
	item.row = result(response);
	item.metrics = undefined;
	item.source = undefined;
	item.memory = item.persisted = item.replacement = undefined;
	return fileOf(item,item.row.meta.index ? "" : await sourcePart(item,0));
}

export async function saveOriginal(id:string):Promise<JsonEditorFile> {
	const item = entry(id);
	await requestLocalWrite(id);
	return queue(item,async () => {
		const snapshot=item.replacement && !item.row.meta.changed?.length ? new WeakRef(item.replacement) : undefined;
		if (item.local === "disk") {
			const file=await diskOriginal(item,false);
			item.cleanSnapshot=snapshot;
			return file;
		}
		try {
			const file = await browserOriginal(item,false);
			item.cleanSnapshot=snapshot;
			item.memory = item.persisted = item.replacement = undefined;
			return file;
		} catch (error) {
			if (error instanceof DOMException && ["NotAllowedError","SecurityError"].includes(error.name)) denyWrite(item);
			throw error;
		}
	});
}

export async function reloadOriginal(id:string):Promise<JsonEditorFile> {
	const item = entry(id);
	return queue(item,async () => {
		item.cleanSnapshot=undefined;
		if (item.local === "disk") return diskOriginal(item,true);
		const file = await browserOriginal(item,true);
		item.memory = item.persisted = item.replacement = undefined;
		return file;
	});
}

export function diskPreviewRevision(id:string) {
	const item=entry(id);
	return item.local==="disk" && !localDirty(id) ? item.row.revision : undefined;
}

// A whole-document edit has its own byte ranges. Keep the original index
// and fingerprint for conflict checks until explicit save or discard.
export async function stageLocalDocument(id:string,blob:Blob,expected:string,before?:Blob) {
	const item=entry(id);
	const index=blob.size>pageThreshold ? pipelineIndex.get(blob) ?? await scan(blob,new AbortController().signal,()=>{}) : undefined;
	const content=index ? "" : await blob.text();
	if(!index) JSON.parse(content);
	return queue(item,async()=>{
		const {row}=item;
		if(String(row.meta.version)!==expected) throw new LocalConflict();
		if(before && !localDirty(id)) item.cleanSnapshot=new WeakRef(before);
		if(item.cleanSnapshot?.deref()===blob && item.persisted) {
			const meta={...item.persisted,prefs:row.meta.prefs,version:row.meta.version+1};
			item.row={...row,meta};
			item.persisted=item.replacement=item.memory=item.metrics=undefined;
			item.source=meta.index ? undefined : content;
			return fileOf(item,content);
		}
		item.persisted ??= row.meta;
		item.replacement=blob;
		item.source=index ? undefined : content;
		item.metrics=undefined;
		item.memory=undefined;
		item.row={...row,meta:{...row.meta,bytes:blob.size,index,changed:[],updatedAt:Date.now(),version:row.meta.version+1}};
		return fileOf(item,content);
	});
}
