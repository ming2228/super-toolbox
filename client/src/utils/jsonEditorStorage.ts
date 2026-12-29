import jsonEditorApi, {type JsonEditFileDto, type JsonEditMetaDto} from "../http/jsonEditor.ts";
import type {JsonEditorFile} from "./jsonFile.ts";
import {saveBody, type TextBaseline} from "./jsonTransfer.ts";
import {parseImportJson} from "./jsonFile.ts";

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

// Format the initial view without rewriting the saved text or invalid drafts.
export async function displayFile(file: JsonEditorFile) {
	if (file.large || !file.content || file.content.includes("\n")) return file;
	try {
		const content = await parseImportJson(file.content);
		return content === file.content ? file : {...file, content, formatted: true};
	}
	catch { return file; }
}

export async function listEditorFiles(): Promise<JsonEditorFile[]> {
	return unwrap(await jsonEditorApi.listFiles(), "加载文件列表失败").map(m => fromMeta(m));
}

export async function loadEditorState(preferredId?: string): Promise<{
	files: JsonEditorFile[];
	activeFileId: string | null;
}> {
	const files = await listEditorFiles();
	let activeFileId = preferredId ?? unwrap(await jsonEditorApi.getActive(), "加载当前文件失败").activeFileId;
	if (activeFileId && !files.some((m) => m.id === activeFileId)) {
		activeFileId = files[0]?.id ?? null;
	}
	if (!activeFileId && files[0]) activeFileId = files[0].id;

	if (activeFileId) {
		const fullRes = await jsonEditorApi.getFile(activeFileId);
		const full = fromFull(unwrap(fullRes, "加载文件内容失败"));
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
	const res = await jsonEditorApi.updateFile(id, {
		name: patch.name,
		...(patch.content !== undefined ? saveBody(patch.content, base) : {})
	});
	// A lost response may have been committed. Never overwrite a newer edit.
	if (!res.success && res.code === 409 && base?.textVersion && patch.content !== undefined) {
		const current = await fetchFile(id);
		if (!current.large && current.content === patch.content && (!patch.name || current.name === patch.name)) return current;
	}
	return fromMeta(unwrap(res, "保存失败"), patch.content);
}

export async function fetchFile(id: string): Promise<JsonEditorFile> {
	const res = await jsonEditorApi.getFile(id);
	return fromFull(unwrap(res, "加载失败"));
}

export async function deleteFile(id: string): Promise<void> {
	unwrap(await jsonEditorApi.deleteFile(id), "删除失败");
}

export async function clearAll(): Promise<void> {
	unwrap(await jsonEditorApi.clearFiles(), "清空失败");
}

export async function setActiveFileId(id: string | null): Promise<void> {
	unwrap(await jsonEditorApi.setActive(id), "设置当前文件失败");
}
