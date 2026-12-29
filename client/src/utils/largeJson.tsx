import {Modal, Progress, Typography} from "antd";
import {apiUrl} from "../http/apiBase.ts";
import http from "../http/defaultInstance.ts";
import type {JsonEditFileDto} from "../http/jsonEditor.ts";
import {randomId} from "./randomId.ts";
import {saveDownload} from "./saveDownload.ts";
import {readCachedPage, rememberSource} from "./jsonPageCache.ts";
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
		const {ranges,array,object} = await scan(blob, signal, done => update("正在校验并建立分页", done / blob.size * 20));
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
		if (file.large) rememberSource(file.large,blob,ranges);
		return {id:file.id,name:file.name,content:"",large:file.large,updatedAt:file.update_at * 1000};
	} catch (error) {
		if (staged) await http.delete(base(id));
		throw signal.aborted ? signal.reason : error;
	} finally {
		task.close();
	}
}

export async function getPage(id: string, page: number) {
	return result(await http.get<{text:string;revision:number}>(chunk(id,page)));
}

export function readPage(id: string, meta: LargeJson, page: number) {
	return readCachedPage(meta,page,() => getPage(id,page));
}

export async function savePage(id: string, page: number, text: string, revision: number) {
	const response = await http.put<LargeJson>(chunk(id,page), {text,revision});
	// A retry after a lost response can see the already committed revision.
	// Only accept that exact content, never overwrite a concurrent edit.
	if (!response.success && response.code === 409) {
		const current = await getPage(id,page);
		if (current.revision === revision+1 && current.text === text) {
			const meta = (await fetchFile(id)).large;
			if (meta?.revision === current.revision) return meta;
		}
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
		if ((await fetchFile(id)).large?.revision !== meta.revision) throw new Error("文件已变更，请重新打开后再导出");
		task.signal.throwIfAborted();
		task.update("正在保存",99,true);
		parts.push(close);
		const blob = new Blob(parts,{type:"application/json;charset=utf-8"});
		if (await saveDownload(blob,/\.json$/i.test(name) ? name : name + ".json") === "failed") throw new Error("导出失败");
	} finally { task.close(); }
}
