import {isLocalId,measureLocal,pristineImport,readLocal,writeLocal} from "./jsonLocal.ts";
import {Modal, Progress, Typography} from "antd";
import {apiUrl} from "../http/apiBase.ts";
import http from "../http/defaultInstance.ts";
import type {JsonEditFileDto} from "../http/jsonEditor.ts";
import {randomId} from "./randomId.ts";
import {saveDownload} from "./saveDownload.ts";
import {CloudRevisionConflict, readCachedPage, rememberSource} from "./jsonPageCache.ts";
import {fetchFile} from "./jsonEditorStorage.ts";
import type {JsonEditorFile} from "./jsonFile.ts";
import type {LargeJson} from "./jsonPages.ts";
import {isLocalRunnerService} from "../http/serviceContext.ts";
import {uploadPages} from "./jsonTransfer.ts";
import {scan} from "./jsonCompute.ts";

const base = (id: string) => apiUrl("/jsonEditor/large/" + encodeURIComponent(id));
const chunk = (id: string, page: number) => base(id) + "/chunks/" + page;
function result<T>(packet: AppClient.Result<T>) {
	if (!packet.success || !packet.result) throw new Error(packet.message || "大文件传输失败");
	return packet.result;
}

function progressDialog(action: string, name: string) {
	const controller = new AbortController();
	const modal = Modal.info({
		title: action + "大文件", zIndex: 2400, icon:null, keyboard:false, mask:{closable:false},
		content:name, okText:"取消" + action, onOk:() => controller.abort(new Error("已取消" + action))
	});
	let last = "";
	return {
		signal:controller.signal,
		update(label: string, value: number, committing = false) {
			const percent = Math.floor(value);
			if (controller.signal.aborted || last === label + percent) return;
			last = label + percent;
			modal.update({okButtonProps:{disabled:committing}, content:<>
				<Typography.Paragraph ellipsis>{name}</Typography.Paragraph>
				{label}<Progress percent={percent}/>
			</>});
		},
		close:modal.destroy
	};
}

export async function importLargeJson(blob: Blob, name: string): Promise<JsonEditorFile> {
	const id = randomId();
	const task = progressDialog("导入",name);
	const {signal,update} = task;
	let staged = false;
	try {
		const {ranges,array,object,metrics} = await scan(blob, signal, done => update("正在校验并建立分页", done / blob.size * 20));
		await uploadPages(ranges.length, isLocalRunnerService() ? 1 : 3, signal, async (i, stopped) => {
			const [start,end] = ranges[i];
			const bytes = await blob.slice(start,end).arrayBuffer();
			if (stopped()) return;
			const text = new TextDecoder("utf-8",{ignoreBOM:true}).decode(bytes);
			staged = true;
			result(await http.put(chunk(id,i), {text}));
		}, done => update("正在上传",20 + 79 * done / ranges.length));
		signal.throwIfAborted();
		update("正在保存",99,true);
		const file = result(await http.post<JsonEditFileDto>(base(id) + "/finish", {name,parts:ranges.length,bytes:blob.size,array,object}));
		if (file.large) {
			if (metrics) file.large.metrics = metrics;
			rememberSource(file.large,blob,ranges);
		}
		return {id:file.id,name:file.name,content:"",large:file.large,updatedAt:file.update_at * 1000};
	} catch (error) {
		if (staged) await http.delete(base(id));
		throw signal.aborted ? signal.reason : error;
	} finally {
		task.close();
	}
}

export async function getPage(id: string, page: number) {
	const response=await http.get<{text:string;revision:number}>(chunk(id,page));
	if(!response.success && response.code===404) throw new CloudRevisionConflict();
	return result(response);
}

export function readPage(id: string, meta: LargeJson, page: number) {
	if (isLocalId(id)) return readLocal(id,page);
	return readCachedPage(meta,page,() => getPage(id,page));
}

export async function loadMetrics(id:string,meta:LargeJson,signal?:AbortSignal):Promise<[number,number][]> {
	signal?.throwIfAborted();
	let metrics = meta.metrics;
	if (!metrics && isLocalId(id)) metrics = await measureLocal(id,meta.revision);
	signal?.throwIfAborted();
	if (!metrics) {
		const packet = await http.get<{revision:number;metrics:[number,number][]}>(base(id)+"/metrics",undefined,{signal,timeout:60_000});
		signal?.throwIfAborted();
		const data = result(packet);
		if (data.revision !== meta.revision) throw new Error("文件已变更，请重新打开");
		metrics = data.metrics;
	}
	if (!Array.isArray(metrics) || metrics.length !== meta.parts || metrics.some(pair =>
		!Array.isArray(pair) || pair.length !== 2 || !Number.isSafeInteger(pair[0]) ||
		!Number.isSafeInteger(pair[1]) || pair[0] < 0 || pair[1] < pair[0])) throw new Error("文件分块统计无效");
	return metrics.map(([members,lines]) => [members,lines]);
}

export async function savePage(id: string, page: number, text: string, revision: number) {
	const updated = isLocalId(id) ? (await writeLocal(id,page,text,revision)).large! : await saveCloudPage(id,page,text,revision);
	return updated;
}

async function saveCloudPage(id:string,page:number,text:string,revision:number) {
	const response = await http.put<LargeJson>(chunk(id,page), {text,revision});
	// A retry after a lost response can see the already committed revision.
	// Only accept that exact content, never overwrite a concurrent edit.
	if (!response.success && response.code === 404) throw new CloudRevisionConflict();
	if (!response.success && response.code === 409) {
		const current = await getPage(id,page).catch(()=>undefined);
		if (current && current.revision === revision+1 && current.text === text) {
			const meta = (await fetchFile(id)).large;
			if (meta?.revision === current.revision) return meta;
		}
		throw new CloudRevisionConflict();
	}
	return result(response);
}

export function delimiters(meta: LargeJson) {
	return meta.array ? ["[","]"] : meta.object ? ["{","}"] : ["",""];
}

export async function exportLargeJson(id: string, name: string, meta: LargeJson) {
	const task = progressDialog("导出",name);
	const [open,close] = delimiters(meta);
	try {
		const parts: BlobPart[] = [open];
		for (let i=0; i<meta.parts; i++) {
			task.signal.throwIfAborted();
			const text = await readPage(id,meta,i);
			if (i && open) parts.push(",");
			parts.push(new Blob([text]));
			task.update("正在读取",99 * (i + 1) / meta.parts);
		}
		task.signal.throwIfAborted();
		if (!isLocalId(id) && (await fetchFile(id)).large?.revision !== meta.revision) throw new Error("文件已变更，请重新打开后再导出");
		task.signal.throwIfAborted();
		task.update("正在保存",99,true);
		parts.push(close);
		const blob = new Blob(parts,{type:"application/json;charset=utf-8"});
		if (await saveDownload(blob,/\.json$/i.test(name) ? name : name + ".json") === "failed") throw new Error("导出失败");
	} finally { task.close(); }
}

export async function publishPages(file:JsonEditorFile, meta:LargeJson) {
	const id=randomId(), task=progressDialog("上传",file.name);
	try {
		await uploadPages(meta.parts,2,task.signal,async (i,stopped)=>{
			const text=await readLocal(file.id,i);
			if (!stopped()) result(await http.put(chunk(id,i),{text}));
		},done=>task.update("正在上传",done/meta.parts*98));
		task.signal.throwIfAborted();
		task.update("正在保存",99,true);
		const saved=result(await http.post<JsonEditFileDto>(base(id)+"/finish",{array:meta.array,object:meta.object,bytes:meta.bytes,parts:meta.parts,revision:meta.revision,name:file.name}));
		// The uploaded ranges match this exact local revision. Reuse their counts
		// so publishing does not immediately scan the same file on the server.
		if (saved.large && meta.metrics) saved.large.metrics=meta.metrics;
		const source=pristineImport(file.id,meta.revision);
		if(saved.large && source) rememberSource(saved.large,source.blob,source.ranges);
		return {id:saved.id,name:saved.name,large:saved.large,content:"",updatedAt:saved.update_at*1000};
	} catch(e) {
		await http.delete(base(id)).catch(()=>{});
		throw e;
	} finally { task.close(); }
}
