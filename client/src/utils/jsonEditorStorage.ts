import jsonEditorApi from "../http/jsonEditor.ts";
import type {JsonEditorFile} from "./jsonFile.ts";

function unwrap<T>(res: AppClient.Result<T>, fallbackMsg: string): T {
	if (!res.success || res.result === null || res.result === undefined) {
		throw new Error(res.message || fallbackMsg);
	}
	return res.result;
}

function fromMeta(m: {id: string; name: string; update_at: number}, content = ""): JsonEditorFile {
	return {id: m.id, name: m.name, content, updatedAt: m.update_at * 1000};
}

function fromFull(f: {id: string; name: string; update_at: number; json_text: string}): JsonEditorFile {
	return fromMeta(f, f.json_text);
}

export async function loadEditorState(): Promise<{
	files: JsonEditorFile[];
	activeFileId: string | null;
}> {
	const listRes = await jsonEditorApi.listFiles();
	const activeRes = await jsonEditorApi.getActive();
	const metas = unwrap(listRes, "加载文件列表失败");
	let activeFileId = unwrap(activeRes, "加载当前文件失败").activeFileId;
	if (activeFileId && !metas.some((m) => m.id === activeFileId)) {
		activeFileId = metas[0]?.id ?? null;
	}
	if (!activeFileId && metas[0]) activeFileId = metas[0].id;

	const files: JsonEditorFile[] = metas.map((m) => fromMeta(m));
	if (activeFileId) {
		const fullRes = await jsonEditorApi.getFile(activeFileId);
		const full = fromFull(unwrap(fullRes, "加载文件内容失败"));
		const idx = files.findIndex((f) => f.id === activeFileId);
		if (idx >= 0) files[idx] = full;
	}
	return {files, activeFileId};
}

export async function createFile(file: JsonEditorFile): Promise<JsonEditorFile> {
	const res = await jsonEditorApi.createFile({
		id: file.id,
		name: file.name,
		json_text: file.content
	});
	return fromFull(unwrap(res, "新建失败"));
}

export async function updateFile(
	id: string,
	patch: {name?: string; content?: string}
): Promise<JsonEditorFile> {
	const res = await jsonEditorApi.updateFile(id, {
		name: patch.name,
		json_text: patch.content
	});
	return fromFull(unwrap(res, "保存失败"));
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
