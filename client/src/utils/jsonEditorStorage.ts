import {CloudRevisionConflict} from "./jsonPageCache.ts";
import {isLocalId, listLocal, openLocal, removeLocal, writeLocal} from "./jsonLocal.ts";
import {clearPrefs,forgetPrefs,loadPrefs,waitPrefs} from "./jsonPreferences.ts";
import {message} from "antd";
import jsonEditorApi, {type JsonEditFileDto, type JsonEditMetaDto} from "../http/jsonEditor.ts";
import type {JsonEditorFile} from "./jsonFile.ts";
import {saveBody, type TextBaseline} from "./jsonTransfer.ts";

function unwrap<T>(res: AppClient.Result<T>, fallbackMsg: string): T {
	if (!res.success || res.result === null || res.result === undefined) {
		throw new Error(res.message || fallbackMsg);
	}
	return res.result;
}

function fromMeta(m: JsonEditMetaDto, content = ""): JsonEditorFile {
	return {id: m.id, name: m.name, content, updatedAt: m.update_at * 1000, bytes: m.bytes, large: m.large, textVersion: m.textVersion};
}

function fromFull(f: JsonEditFileDto): JsonEditorFile {
	return fromMeta(f, f.json_text);
}

// Keep the exact versioned source for patches and undo. Formatting is a view preference.
export function displayFile(file: JsonEditorFile) {
	return file;
}

export async function listEditorFiles(): Promise<JsonEditorFile[]> {
	const cloud=unwrap(await jsonEditorApi.listFiles(), "加载文件列表失败").map(m => fromMeta(m));
	const local=await listLocal().catch(e=>{message.warning(e.message);return [];});
	return [...local,...cloud];
}

export async function loadEditorState(preferredId?: string): Promise<{
	files: JsonEditorFile[];
	activeFileId: string | null;
}> {
	const files = await listEditorFiles();
	let activeFileId = preferredId ?? unwrap(await jsonEditorApi.getActive(), "加载当前文件失败").activeFileId;
	if (activeFileId && !files.some((m) => m.id === activeFileId)) {
		activeFileId = files.find(f=>!f.local)?.id ?? null;
	}
	if (!activeFileId) activeFileId = files.find(f=>!f.local)?.id ?? null;

	if (activeFileId) {
		const full = await fetchFile(activeFileId);
		const idx = files.findIndex((f) => f.id === activeFileId);
		if (idx >= 0) files[idx] = await displayFile(full);
	}
	return {files, activeFileId};
}

export async function createFile(file: JsonEditorFile): Promise<JsonEditorFile> {
	const res = await jsonEditorApi.createFile({
		id: file.id,
		name: file.name,
		json_text: file.content
	});
	return fromMeta(unwrap(res, "新建失败"), file.content);
}

export async function updateFile(
	id: string,
	patch: {name?: string; content?: string},
	base?: TextBaseline
): Promise<JsonEditorFile> {
	if (isLocalId(id)) {
		if(patch.content===undefined) throw Error("本地文件不可重命名");
		return writeLocal(id,0,patch.content);
	}
	const res = await jsonEditorApi.updateFile(id, {
		name: patch.name,
		...(patch.content !== undefined ? saveBody(patch.content, base) : {})
	});
	// A lost response may have been committed. Never overwrite a newer edit.
	if (!res.success && res.code===404 && patch.content!==undefined) throw new CloudFileMissing();
	if (!res.success && res.code === 409 && base?.textVersion && patch.content !== undefined) {
		const current = await fetchFile(id);
		if (!current.large && current.content === patch.content && (!patch.name || current.name === patch.name)) return current;
		throw new CloudRevisionConflict();
	}
	return fromMeta(unwrap(res, "保存失败"), patch.content);
}

export class CloudFileMissing extends CloudRevisionConflict {}

export async function fetchFile(id: string): Promise<JsonEditorFile> {
	if (isLocalId(id)) {
		const file=await openLocal(id);
		await loadPrefs(id);
		return file;
	}
	const res = await jsonEditorApi.getFile(id);
	if(!res.success && res.code===404) throw new CloudFileMissing();
	const file=fromFull(unwrap(res, "加载失败"));
	await loadPrefs(id);
	return file;
}

export async function deleteFile(id: string): Promise<void> {
	if (isLocalId(id)) await removeLocal(id);
	else unwrap(await jsonEditorApi.deleteFile(id), "删除失败");
	forgetPrefs(id);
}

export async function clearAll(removed:(id:string)=>void): Promise<void> {
	for(const {id} of await listLocal()) {
		await waitPrefs(id);
		await deleteFile(id);
		removed(id);
	}
	unwrap(await jsonEditorApi.clearFiles(), "清空失败");
	clearPrefs();
}

export async function setActiveFileId(id: string | null): Promise<void> {
	if(id && isLocalId(id)) return;
	unwrap(await jsonEditorApi.setActive(id), "设置当前文件失败");
}
