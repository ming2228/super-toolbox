import {createContext, createElement, useContext, useLayoutEffect, useMemo, useRef, type ReactNode} from "react";
import {useNavigate} from "react-router-dom";
import {message} from "antd";
import {createFile, displayFile, listEditorFiles, setActiveFileId} from "./jsonEditorStorage.ts";
import {resolveUniqueFileName, type JsonEditorFile} from "./jsonFile.ts";
import {randomId} from "./randomId.ts";
import {pageThreshold} from "./jsonPages.ts";
import {importLargeJson} from "./largeJson.tsx";

type Editor = {
	flush: () => Promise<void>;
	open: (file: JsonEditorFile, existing: JsonEditorFile[]) => Promise<void>;
};
type Bridge = {editor?: Editor; busy?: boolean; preferred?: JsonEditorFile};
const Context = createContext<{bridge: Bridge; allowed: boolean} | null>(null);

export function JsonExportProvider({allowed, children}: {allowed: boolean; children: ReactNode}) {
	const bridge = useRef<Bridge>({}).current;
	const value = useMemo(() => ({bridge, allowed}), [bridge, allowed]);
	return createElement(Context.Provider, {value}, children);
}

// 已访问的工具页会保持挂载，切换文件前必须先保存当前编辑器的草稿。
export function useJsonExportTarget(editor: Editor) {
	const bridge = useContext(Context)?.bridge;
	const initial = useRef(bridge?.preferred);
	useLayoutEffect(() => {
		if (!bridge) return;
		bridge.editor = editor;
		delete bridge.preferred;
		return () => { delete bridge.editor; };
	}, [bridge, editor]);
	return initial;
}

export function useJsonExportImport() {
	const context = useContext(Context);
	const navigate = useNavigate();
	return async (blob: Blob, filename: string) => {
		if (!context?.allowed) throw new Error("当前账号未启用 JSON 编辑器");
		const {bridge} = context;
		if (bridge.busy) throw new Error("正在导入其他文件，请稍后重试");
		bridge.busy = true;
		try {
			// 两个导出器均已生成 JSON，直接保存原文，保留格式选项和大整数精度。
			if (!blob.size) throw new Error("导出文件为空");
			const existing = await listEditorFiles();
			await bridge.editor?.flush();
			const name = resolveUniqueFileName(filename, existing.map(file => file.name));
			const saved = blob.size > pageThreshold ? await importLargeJson(blob,name)
				: await createFile({id:randomId(), name, content:await blob.text(), updatedAt:Date.now()});
			if (bridge.editor) {
				await bridge.editor.open(await displayFile(saved), existing);
			} else {
				bridge.preferred = saved;
				await setActiveFileId(saved.id).catch(() => message.warning("文件已导入，未能保存当前文件选择"));
			}
			navigate("/json-editor");
		} finally {
			bridge.busy = false;
		}
	};
}
