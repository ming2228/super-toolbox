import {EditorWrites} from "../utils/editorWrites.ts";
import {guardDraft} from "../utils/draftGuard.ts";
import {randomId} from "../utils/randomId.ts";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import {useCallback, useEffect, useRef, useState} from "react";
import {showImportDraft} from "../utils/showImportDraft.tsx";
import {Flex, Spin, Typography, message} from "antd";
import FileListPanel from "../components/jsonEditor/FileListPanel.tsx";
import JsonEditorPanel, {type JsonEditorPanelHandle} from "../components/jsonEditor/JsonEditorPanel.tsx";
import {
	createNewFile,
	downloadJsonFile,
	parseImportJson,
	resolveUniqueFileName,
	type JsonEditorFile
} from "../utils/jsonFile.ts";
import {
	clearAll,
	createFile,
	deleteFile,
	fetchFile,
	loadEditorState,
	listEditorFiles,
	setActiveFileId as storeActiveId,
	updateFile
} from "../utils/jsonEditorStorage.ts";

function useDebouncedCallback(fn: (file: JsonEditorFile) => void, ms: number) {
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const fnRef = useRef(fn);
	fnRef.current = fn;
	const cancel = useCallback(() => {
		if (timer.current) clearTimeout(timer.current);
	}, []);
	useEffect(() => cancel, [cancel]);
	const schedule = useCallback(
		(file: JsonEditorFile) => {
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => fnRef.current(file), ms);
		},
		[ms]
	);
	return [schedule, cancel] as const;
}

export default function JsonEditorPage() {
	const editorRef = useRef<JsonEditorPanelHandle>(null);
	const [loading, setLoading] = useState(true);
	const [files, setFiles] = useState<JsonEditorFile[]>([]);
	const [activeFileId, setActiveId] = useState<string | null>(null);
	const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());
	useEffect(() => guardDraft(() => dirtyIds.size > 0), [dirtyIds]);
	const [importing, setImporting] = useState(false);
	const [importLabel, setImportLabel] = useState("");

	const activeFile = files.find((f) => f.id === activeFileId) ?? null;

	const loadSeq = useRef(0);
	const writes = useRef(new EditorWrites());
	const setActiveFileId = (id: string | null) => writes.current.run("selection", () => storeActiveId(id));
	const saves = useRef(new Map<string, JsonEditorFile>());
	const persistFile = useCallback((file: JsonEditorFile) => writes.current.run("file:" + file.id, async () => {
		if (saves.current.get(file.id) !== file) return;
		try {
			const saved = await updateFile(file.id, {content: file.content});
			if (saves.current.get(file.id) !== file) return;
			saves.current.delete(file.id);
			setFiles((prev) => prev.map((f) => (f.id === saved.id ? {...f, ...saved} : f)));
			setDirtyIds((prev) => {
				const next = new Set(prev);
				next.delete(file.id);
				return next;
			});
		} catch (e) {
			message.error(e instanceof Error ? e.message : "保存失败");
			throw e;
		}
	}), []);

	const [debouncedPersist, cancelPersist] = useDebouncedCallback((file: JsonEditorFile) => {
		void persistFile(file).catch(() => {});
	}, 300);

	const restoreEditor = useCallback(async (preferredId?: string) => {
		const seq = ++loadSeq.current;
		try {
			const state = await loadEditorState(preferredId);
			if (seq !== loadSeq.current) return;
			setFiles(state.files);
			setActiveId(state.activeFileId);
		} catch (e) {
			if (seq === loadSeq.current) message.error(e instanceof Error ? e.message : "加载失败");
		} finally {
			if (seq === loadSeq.current) setLoading(false);
		}
	}, []);

	useEffect(() => { void restoreEditor(); }, [restoreEditor]);

	useDataImportSuccess("json", ({overwritten}) => {
		if (activeFile && overwritten.json?.includes(activeFile.name)) {
			cancelPersist();
			saves.current.delete(activeFile.id);
			if (dirtyIds.has(activeFile.id)) {
				showImportDraft(activeFile.name, editorRef.current?.getContent() ?? activeFile.content);
				setDirtyIds(prev => {
					const next = new Set(prev);
					next.delete(activeFile.id);
					return next;
				});
			}
			// 卸载只在初始化时读取内容的编辑器，防止切换文件时回写旧内容。
			setLoading(true);
			setActiveId(null);
		} else if (activeFile) {
			const seq = ++loadSeq.current;
			void listEditorFiles().then(list => {
				if (seq !== loadSeq.current) return;
				setFiles(prev => {
					const existing = new Map(prev.map(f => [f.id, f]));
					return list.map(file => existing.get(file.id) ?? file);
				});
			}).catch(() => message.error("加载文件列表失败"));
			return;
		}
		void restoreEditor(activeFile?.id);
	});

	const flushActiveEditor = useCallback(async () => {
		if (!activeFile) return;
		// onChange records the latest draft synchronously, before the debounce.
		let draft;
		while ((draft = saves.current.get(activeFile.id))) {
			cancelPersist();
			await persistFile(draft);
		}
	}, [activeFile, persistFile, cancelPersist]);

	const activateFile = async (id: string) => {
		const seq = ++loadSeq.current;
		if (id === activeFileId) return;
		try {
			const full = await fetchFile(id);
			if (seq !== loadSeq.current) return;
			await flushActiveEditor();
			if (seq !== loadSeq.current) return;
			setFiles(prev => prev.map(f => f.id === id ? full : f));
			setActiveId(id);
			await setActiveFileId(id).catch(() => {
				if (seq === loadSeq.current) message.warning("保存当前文件选择失败");
			});
		} catch (e) {
			if (seq === loadSeq.current) message.error(e instanceof Error ? e.message : "打开失败");
		}
	};

	const createFromScript = async (content:string) => {
		++loadSeq.current;
		await flushActiveEditor();
		const names = files.map(file => file.name);
		const name = resolveUniqueFileName((activeFile?.name ?? "JSON").replace(/\.json$/i, "") + "-转换.json", names);
		const saved = await createFile({id:randomId(), name, content, updatedAt:Date.now()});
		setFiles(prev => [saved, ...prev]);
		setActiveId(saved.id);
		try {await setActiveFileId(saved.id);}
		catch {message.warning("文档已新建，未能保存当前文档选择");}
	};

	const handleNew = async () => {
		++loadSeq.current;
		try {
			await flushActiveEditor();
		} catch {
			return;
		}
		const names = files.map((f) => f.name);
		const file = createNewFile(names);
		try {
			const saved = await createFile(file);
			await setActiveFileId(saved.id);
			setFiles((prev) => [saved, ...prev]);
			setActiveId(saved.id);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "新建失败");
		}
	};

	const handleImportFiles = async (fileList: FileList | File[]) => {
		++loadSeq.current;
		const arr = Array.from(fileList);
		if (arr.length === 0) return;
		setImporting(true);
		try {
			await flushActiveEditor();
		} catch {
			setImporting(false);
			setImportLabel("");
			return;
		}
		let names = files.map((f) => f.name);
		let lastImportedId: string | null = null;
		for (const file of arr) {
			setImportLabel(`正在解析 ${file.name}…`);
			try {
				const raw = await file.text();
				const content = await parseImportJson(raw);
				const name = resolveUniqueFileName(file.name, names);
				names = [...names, name];
				const item: JsonEditorFile = {
					id: randomId(),
					name,
					content,
					updatedAt: Date.now()
				};
				const saved = await createFile(item);
				lastImportedId = saved.id;
				setFiles((prev) => [saved, ...prev]);
			} catch {
				message.error(`无效的 JSON 文件：${file.name}`);
			}
		}
		if (lastImportedId) {
			setActiveId(lastImportedId);
			try {
				await setActiveFileId(lastImportedId);
			} catch (error) {
				message.error(error instanceof Error ? error.message : "保存当前文件选择失败");
			}
		}
		setImporting(false);
		setImportLabel("");
	};

	const handleEditorChange = (content: string, options?: {immediate?: boolean}) => {
		if (!activeFile) return;
		const updated: JsonEditorFile = {...activeFile, content, updatedAt: Date.now()};
		setFiles((prev) => prev.map((f) => (f.id === updated.id ? updated : f)));
		saves.current.set(updated.id, updated);
		setDirtyIds((prev) => new Set(prev).add(updated.id));
		if (options?.immediate) {
			cancelPersist();
			void persistFile(updated).catch(() => {});
		} else {
			debouncedPersist(updated);
		}
	};

	const handleRename = async (id: string, name: string) => {
		const target = files.find((f) => f.id === id);
		if (!target) return;
		const unique = resolveUniqueFileName(
			name,
			files.filter((f) => f.id !== id).map((f) => f.name)
		);
		try {
			const saved = await updateFile(id, {name: unique});
			setFiles((prev) =>
				prev.map((f) => (f.id === id ? {...f, name: saved.name, updatedAt: saved.updatedAt} : f))
			);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "重命名失败");
		}
	};

	const handleDelete = async (id: string) => {
		++loadSeq.current;
		try {
			await deleteFile(id);
			if (activeFileId === id) cancelPersist();
			saves.current.delete(id);
			setDirtyIds(prev => { const next = new Set(prev); next.delete(id); return next; });
			const next = files.filter((f) => f.id !== id);
			setFiles(next);
			if (activeFileId === id) {
				const nextId = next[0]?.id ?? null;
				if (nextId) {
					try {
						await setActiveFileId(nextId);
						const full = await fetchFile(nextId);
						setFiles((prev) => prev.map((f) => (f.id === nextId ? full : f)));
						setActiveId(nextId);
					} catch (e) {
						message.error(e instanceof Error ? e.message : "打开失败");
						try {
							await setActiveFileId(null);
						} catch {
							/* best-effort rollback; deleted file cannot be restored */
						}
						setActiveId(null);
					}
				} else {
					setActiveId(null);
					await setActiveFileId(null);
				}
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "删除失败");
		}
	};

	const handleExport = async (id: string) => {
		try {
			let file = files.find((f) => f.id === id);
			if (!file) return;
			if (id === activeFileId && editorRef.current) {
				file = {...file, content: editorRef.current.getContent()};
			} else {
				file = await fetchFile(id);
			}
			await downloadJsonFile(file.name, file.content);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "导出失败");
		}
	};

	const handleClearAll = async () => {
		++loadSeq.current;
		try {
			await clearAll();
			cancelPersist();
			saves.current.clear();
			setFiles([]);
			setActiveId(null);
			setDirtyIds(new Set());
		} catch (e) {
			message.error(e instanceof Error ? e.message : "清空失败");
		}
	};

	if (loading) {
		return (
			<Flex align="center" justify="center" style={{height: "100%"}}>
				<Spin size="large" />
			</Flex>
		);
	}

	return (
		<div className="json-editor-page">
			<Flex className="json-editor-page-body flex-1" gap="middle">
				<FileListPanel
					files={files}
					activeFileId={activeFileId}
					dirtyIds={dirtyIds}
					importing={importing}
					importLabel={importLabel}
					onSelect={(id) => void activateFile(id)}
					onNew={() => void handleNew()}
					onImportFiles={(list) => void handleImportFiles(list)}
					onRename={(id, name) => void handleRename(id, name)}
					onDelete={(id) => void handleDelete(id)}
					onExport={(id) => void handleExport(id)}
					onClearAll={() => void handleClearAll()}
				/>
				{activeFile ? (
					<JsonEditorPanel
						ref={editorRef}
						key={activeFile.id}
						fileId={activeFile.id}
						fileName={activeFile.name}
						initialContent={activeFile.content}
						initialMode="text"
						onChange={handleEditorChange}
						onCreate={createFromScript}
					/>
				) : (
					<Flex align="center" justify="center" className="flex-1">
						<Typography.Text type="secondary">请新建或导入 JSON 文件</Typography.Text>
					</Flex>
				)}
			</Flex>
		</div>
	);
}
