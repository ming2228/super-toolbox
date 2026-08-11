import {useCallback, useEffect, useRef, useState} from "react";
import {Button, Flex, Spin, Typography, message} from "antd";
import {ArrowLeftOutlined} from "@ant-design/icons";
import {Link} from "react-router-dom";
import FileListPanel from "../components/jsonEditor/FileListPanel.tsx";
import JsonEditorPanel, {type JsonEditorPanelHandle} from "../components/jsonEditor/JsonEditorPanel.tsx";
import {
	createNewFile,
	downloadJsonFile,
	isLargeJson,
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
	setActiveFileId,
	updateFile
} from "../utils/jsonEditorStorage.ts";

function useDebouncedCallback(fn: (file: JsonEditorFile) => void, ms: number) {
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const fnRef = useRef(fn);
	fnRef.current = fn;
	return useCallback(
		(file: JsonEditorFile) => {
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => fnRef.current(file), ms);
		},
		[ms]
	);
}

export default function JsonEditorPage() {
	const editorRef = useRef<JsonEditorPanelHandle>(null);
	const [loading, setLoading] = useState(true);
	const [files, setFiles] = useState<JsonEditorFile[]>([]);
	const [activeFileId, setActiveId] = useState<string | null>(null);
	const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());
	const [importing, setImporting] = useState(false);
	const [importLabel, setImportLabel] = useState("");

	const activeFile = files.find((f) => f.id === activeFileId) ?? null;

	const persistFile = useCallback(async (file: JsonEditorFile) => {
		try {
			const saved = await updateFile(file.id, {content: file.content});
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
	}, []);

	const debouncedPersist = useDebouncedCallback((file: JsonEditorFile) => {
		void persistFile(file).catch(() => {});
	}, 300);

	useEffect(() => {
		void (async () => {
			try {
				const state = await loadEditorState();
				setFiles(state.files);
				setActiveId(state.activeFileId);
			} catch (e) {
				message.error(e instanceof Error ? e.message : "加载失败");
			} finally {
				setLoading(false);
			}
		})();
	}, []);

	const flushActiveEditor = useCallback(async (): Promise<JsonEditorFile | null> => {
		if (!activeFile || !editorRef.current) return activeFile;
		const content = editorRef.current.getContent();
		const updated: JsonEditorFile = {...activeFile, content, updatedAt: Date.now()};
		setFiles((prev) => prev.map((f) => (f.id === updated.id ? updated : f)));
		await persistFile(updated);
		return updated;
	}, [activeFile, persistFile]);

	const activateFile = async (id: string) => {
		if (id === activeFileId) return;
		try {
			await flushActiveEditor();
		} catch {
			return;
		}
		const previousId = activeFileId;
		try {
			await setActiveFileId(id);
			const full = await fetchFile(id);
			setFiles((prev) => prev.map((f) => (f.id === id ? full : f)));
			setActiveId(id);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "打开失败");
			try {
				await setActiveFileId(previousId);
			} catch {
				/* best-effort rollback */
			}
		}
	};

	const handleNew = async () => {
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
					id: crypto.randomUUID(),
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
			await setActiveFileId(lastImportedId);
		}
		setImporting(false);
		setImportLabel("");
	};

	const handleEditorChange = (content: string, options?: {immediate?: boolean}) => {
		if (!activeFile) return;
		const updated: JsonEditorFile = {...activeFile, content, updatedAt: Date.now()};
		setFiles((prev) => prev.map((f) => (f.id === updated.id ? updated : f)));
		setDirtyIds((prev) => new Set(prev).add(updated.id));
		if (options?.immediate) {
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
		try {
			await deleteFile(id);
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
			downloadJsonFile(file.name, file.content);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "导出失败");
		}
	};

	const handleClearAll = async () => {
		try {
			await clearAll();
			setFiles([]);
			setActiveId(null);
			setDirtyIds(new Set());
		} catch (e) {
			message.error(e instanceof Error ? e.message : "清空失败");
		}
	};

	if (loading) {
		return (
			<Flex align="center" justify="center" style={{height: "100vh"}}>
				<Spin size="large" />
			</Flex>
		);
	}

	return (
		<div className="json-editor-page">
			<Flex align="center" gap="middle" className="json-editor-page-header shrink-0">
				<Link to="/">
					<Button icon={<ArrowLeftOutlined />}>返回</Button>
				</Link>
				<Typography.Title level={4} style={{margin: 0}}>
					JSON 编辑器
				</Typography.Title>
			</Flex>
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
						initialMode={
							isLargeJson(activeFile.content) || !activeFile.content.trim().includes("\n")
								? "code"
								: "tree"
						}
						onChange={handleEditorChange}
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
