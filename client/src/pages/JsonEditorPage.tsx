import type {TextBaseline} from "../utils/jsonTransfer.ts";
import {EditorWrites} from "../utils/editorWrites.ts";
import {useJsonAutosave} from "../components/jsonEditor/useJsonAutosave.tsx";
import {InvalidDraft} from "../utils/jsonAutosave.ts";
import {validateLargeText} from "../utils/jsonCompute.ts";
import {JSON_PREVIEW_INLINE_LIMIT} from "../utils/jsonFormatAsync.ts";
import {useJsonExportTarget} from "../utils/useJsonExportImport.ts";
import {guardDraft} from "../utils/draftGuard.ts";
import {randomId} from "../utils/randomId.ts";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import {useCallback, useEffect, useRef, useState} from "react";
import {showImportDraft} from "../utils/showImportDraft.tsx";
import {Flex, Spin, Typography, message} from "antd";
import FileListPanel from "../components/jsonEditor/FileListPanel.tsx";
import LargeJsonPanel, {type LargeJsonHandle} from "../components/jsonEditor/LargeJsonPanel.tsx";
import {exportLargeJson, importLargeJson} from "../utils/largeJson.tsx";
import {MiB, pageThreshold} from "../utils/jsonPages.ts";
import {transferCache} from "../utils/jsonPageCache.ts";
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
	displayFile,
	fetchFile,
	loadEditorState,
	listEditorFiles,
	setActiveFileId as storeActiveId,
	updateFile
} from "../utils/jsonEditorStorage.ts";


export default function JsonEditorPage() {
	const editorRef = useRef<JsonEditorPanelHandle>(null);
	const largeRef = useRef<LargeJsonHandle>(null);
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
	const saves = useRef(new Map<string,{content:string; baseline:TextBaseline}>());
	const {queue,status} = useJsonAutosave(activeFile?.large ? undefined : activeFile?.id,async () => {
		if (!activeFile) return;
		const {id} = activeFile;
		const draft = saves.current.get(id);
		if (!draft) return;
		try {
			if (draft.content.length > JSON_PREVIEW_INLINE_LIMIT) await validateLargeText(draft.content);
			else JSON.parse(draft.content);
		} catch (e) {
			throw new InvalidDraft(e instanceof Error ? e.message : "JSON 格式错误");
		}
		if (saves.current.get(id) !== draft) return;
		if (draft.content !== draft.baseline.content) {
			const saved = await updateFile(id,{content:draft.content},draft.baseline);
			const current = saves.current.get(id);
			if (!current) return;
			current.baseline = saved;
			// Preserve concurrent renames. Keep the committed content as our undo baseline.
			setFiles(prev => prev.map(f => f.id === id ? {...f,content:saved.content,updatedAt:saved.updatedAt,bytes:saved.bytes,textVersion:saved.textVersion,formatted:false} : f));
		}
		if (saves.current.get(id) !== draft) return;
		saves.current.delete(id);
		setDirtyIds(prev => {
			const next = new Set(prev);
			next.delete(id);
			return next;
		});
	},() => editorRef.current?.flushInput());

	const restoreEditor = useCallback(async (preferredId?: string, imported?: JsonEditorFile) => {
		const seq = ++loadSeq.current;
		try {
			const state = await loadEditorState(preferredId);
			if (seq !== loadSeq.current) return;
			const large = state.files.find(f => f.id === imported?.id)?.large;
			if (large && imported?.large) transferCache(imported.large,large);
			setFiles(state.files);
			setActiveId(state.activeFileId);
		} catch (e) {
			if (seq === loadSeq.current) message.error(e instanceof Error ? e.message : "加载失败");
		} finally {
			if (seq === loadSeq.current) setLoading(false);
		}
	}, []);

	useDataImportSuccess("json", ({overwritten}) => {
		if (activeFile && overwritten.json?.includes(activeFile.name)) {
			queue.reset();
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
		if (largeRef.current) await largeRef.current.flush();
		else await queue.flush();
	},[queue]);
	const latestFlush = useRef(flushActiveEditor);
	latestFlush.current = flushActiveEditor;

	// A new document can take several seconds to create. Keep edits made during that request.
	const selectCreated = async (id: string, seq: number) => {
		// A later file selection wins, even when its GET is still pending.
		if (seq !== loadSeq.current) return;
		try {
			await latestFlush.current();
		} catch {
			message.warning("新文件已加入列表，当前页未保存，暂不切换");
			return;
		}
		if (seq !== loadSeq.current) return;
		setActiveId(id);
		await setActiveFileId(id).catch(() => message.warning("文件已创建，未能保存当前文件选择"));
	};

	const initial = useJsonExportTarget({
		flush: async () => {
			if (loading || importing) throw new Error("JSON 编辑器正在加载文件，请稍后重试");
			await flushActiveEditor();
		},
		open: async (saved, existing) => {
			// 创建请求期间用户可能刚打开编辑器。接管尚未完成的初次加载。
			const seq = ++loadSeq.current;
			setFiles(prev => [saved, ...(loading ? existing : prev).filter(file => file.id !== saved.id)]);
			setLoading(false);
			await selectCreated(saved.id,seq);
		}
	});
	useEffect(() => {
		const file = initial.current;
		void restoreEditor(file?.id,file).finally(() => { initial.current = undefined; });
	}, [restoreEditor, initial]);

	const activateFile = async (id: string) => {
		const seq = ++loadSeq.current;
		if (id === activeFileId) return;
		try {
			const full = await displayFile(await fetchFile(id));
			const previous = files.find(f => f.id === id)?.large;
			if (previous && full.large) transferCache(previous,full.large);
			if (seq !== loadSeq.current) return;
			await latestFlush.current();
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
		const seq = ++loadSeq.current;
		await flushActiveEditor();
		const names = files.map(file => file.name);
		const name = resolveUniqueFileName((activeFile?.name ?? "JSON").replace(/\.json$/i, "") + "-转换.json", names);
		const saved = await createFile({id:randomId(), name, content, updatedAt:Date.now()});
		setFiles(prev => [saved, ...prev]);
		await selectCreated(saved.id,seq);
	};

	const handleNew = async () => {
		const seq = ++loadSeq.current;
		try {
			await flushActiveEditor();
		} catch {
			return;
		}
		const names = files.map((f) => f.name);
		const file = createNewFile(names);
		try {
			const saved = await createFile(file);
			setFiles((prev) => [saved, ...prev]);
			await selectCreated(saved.id,seq);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "新建失败");
		}
	};

	const handleImportFiles = async (fileList: FileList | File[]) => {
		const seq = ++loadSeq.current;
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
				const name = resolveUniqueFileName(file.name, names);
				const saved = file.size > pageThreshold ? await importLargeJson(file,name) :
					await createFile({id:randomId(), name, content:await parseImportJson(await file.text()), updatedAt:Date.now()});
				names = [...names, name];
				lastImportedId = saved.id;
				setFiles((prev) => [saved, ...prev]);
			} catch (error) {
				if (error instanceof Error && error.message === "已取消导入") break;
				message.error(`${file.name}：${error instanceof Error ? error.message : "导入失败"}`);
			}
		}
		if (lastImportedId) await selectCreated(lastImportedId,seq);
		setImporting(false);
		setImportLabel("");
	};

	const handleEditorChange = (content: string, options?: {immediate?: boolean}) => {
		if (!activeFile) return;
		const {id} = activeFile;
		const baseline = saves.current.get(id)?.baseline ?? activeFile;
		saves.current.set(id,{content,baseline});
		setDirtyIds(prev => prev.has(id) ? prev : new Set(prev).add(id));
		// UTF-8 needs at most three bytes per UTF-16 code unit. Only measure
		// when a multi-byte character could change the ordinary file's delay.
		const bytes = content.length * 3 <= MiB || (content.length > MiB && content.length * 3 <= pageThreshold)
			? content.length : new Blob([content]).size;
		queue.edit(bytes);
		if (options?.immediate) void queue.flush().catch(()=>{});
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
			if (activeFileId === id) queue.reset();
			saves.current.delete(id);
			setDirtyIds(prev => { const next = new Set(prev); next.delete(id); return next; });
			const next = files.filter((f) => f.id !== id);
			setFiles(prev => prev.filter(f => f.id !== id));
			if (activeFileId === id) {
				const nextId = next[0]?.id ?? null;
				if (nextId) {
					try {
						await setActiveFileId(nextId);
						const full = await displayFile(await fetchFile(nextId));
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
			if (file.large) {
				const meta = id === activeFileId ? await largeRef.current?.flush() : undefined;
				await exportLargeJson(id,file.name,meta ?? file.large);
				return;
			}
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
			queue.reset();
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
				{activeFile?.large ? (
					<LargeJsonPanel key={activeFile.id} ref={largeRef} id={activeFile.id} name={activeFile.name}
						meta={activeFile.large} onCreate={createFromScript} onExport={() => void handleExport(activeFile.id)}
						onChange={(dirty,large) => {
							if (large) setFiles(prev => prev.map(f => f.id === activeFile.id ? {...f,large,updatedAt:Date.now()} : f));
							setDirtyIds(prev => {
								if (prev.has(activeFile.id) === dirty) return prev;
								const next = new Set(prev);
								if (dirty) next.add(activeFile.id);
								else next.delete(activeFile.id);
								return next;
							});
						}}/>
				) : activeFile ? (
					<JsonEditorPanel
						ref={editorRef}
						key={activeFile.id}
						fileId={activeFile.id}
						fileName={activeFile.name}
						saveStatus={status}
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
