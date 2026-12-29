import {guardDraft} from "../utils/draftGuard.ts";
import {userStorage} from "../utils/userStorage.ts";
import {useCallback, useEffect, useRef, useState} from "react";
import {
	ApartmentOutlined, BranchesOutlined, CheckOutlined, DeleteOutlined, EditOutlined, EllipsisOutlined, ExclamationCircleOutlined, ExportOutlined,
	ImportOutlined, LoadingOutlined, PlusOutlined
} from "@ant-design/icons";
import {Alert, Button, Checkbox, Dropdown, Empty, Input, Modal, Popover, Space, Spin, Tooltip, message} from "antd";
import MindMapCanvas from "../components/MindMapCanvas.tsx";
import FlowChartCanvas from "../components/FlowChartCanvas.tsx";
import mindMaps, {saveContent} from "../http/mindMap.ts";
import {isLocalRunnerService} from "../http/serviceContext.ts";
import {
	MIND_MAP_NAME_LIMIT, MIND_MAP_STORAGE_KEY, newMindMap, parseMindMap,
	type MindMapDocument, type MindMapTopic
} from "../../../shared/mindMap.ts";
import {DIAGRAM_FILE_LIMIT, DIAGRAM_LABEL, type DiagramDocument, type DiagramKind, type DiagramSummary, type FlowGraph} from "../../../shared/diagram.ts";
import {downloadDiagramFile, exportDiagram, type DiagramExportFormat} from "../utils/diagramExport.ts";
import "./MindMapPage.css";

const ACTIVE_ID = "super-toolbox:mind-map:active";
const MIGRATED_KEY = "super-toolbox:mind-map:sqlite-migrated";

type Draft = {file: DiagramDocument; document: DiagramDocument; incremental?: boolean};
type NameEntry = {id: string; name: string; kind: DiagramKind};
const documentKinds = ["mind-map", "flowchart"] as const;
const exportFormats = ["json", "svg", "png", "webp", "pdf"] as const;

function readLocal(key: string): string | null {
	try {
		return userStorage.getItem(key);
	} catch {
		return null;
	}
}

function remember(key: string, value: string): void {
	try {
		userStorage.setItem(key, value);
	} catch {
		// The document is already on the server.
	}
}

function unwrap<T>(result: AppClient.Result<T>): T {
	if (!result.success || result.result == null) throw new Error(result.message || "图文档操作失败");
	return result.result;
}

function toSummary({id, name, kind, revision, updatedAt}: DiagramDocument): DiagramSummary {
	return {id, name, kind, revision, updatedAt};
}

async function migrateLegacy(): Promise<MindMapDocument | null> {
	if (readLocal(MIGRATED_KEY)) return null;
	const topics = parseMindMap(readLocal(MIND_MAP_STORAGE_KEY));
	const originalRoot = topics[0]!;
	if (topics.length === 1 && originalRoot.label === newMindMap()[0]!.label && !originalRoot.offset && !originalRoot.comments?.length) return null;
	const saved = unwrap(await mindMaps.migrate(topics));
	remember(MIGRATED_KEY, "1");
	return saved;
}

export default function MindMapPage() {
	const [files, setFiles] = useState<DiagramSummary[]>([]);
	const [draft, setDraft] = useState<Draft | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState("");
	const [busy, setBusy] = useState(false);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState("");
	const [showComments, setShowComments] = useState(true);
	const [nameEntry, setNameEntry] = useState<NameEntry | null>(null);
	const [deleteFile, setDeleteFile] = useState<DiagramSummary | null>(null);
	const [exporting, setExporting] = useState(false);
	const [pdfOptions, setPdfOptions] = useState(false);
	const [includeJson, setIncludeJson] = useState(false);
	const importInput = useRef<HTMLInputElement>(null);
	const contentRef = useRef<HTMLElement>(null);
	const draftRef = useRef<Draft | null>(null);
	const pendingSave = useRef<Promise<boolean> | null>(null);
	const saveTimer = useRef<number | undefined>(undefined);
	const working = useRef(false);
	const initialization = useRef(0);

	const commitDraft = useCallback((current: Draft | null) => {
		draftRef.current = current;
		setDraft(current);
	}, []);

	const selectFile = useCallback((file: DiagramDocument | null) => {
		commitDraft(file ? {file, document: file} : null);
		setSaveError("");
		remember(ACTIVE_ID, file?.id ?? "");
	}, [commitDraft]);

	const load = useCallback(async () => {
		const round = ++initialization.current;
		setLoading(true);
		setLoadError("");
		try {
			const restored = await migrateLegacy();
			const list = unwrap(await mindMaps.list());
			const previousId = readLocal(ACTIVE_ID);
			const preferred = list.find(({id}) => id === previousId) ?? list[0];
			const file = restored ?? (preferred ? unwrap(await mindMaps.get(preferred.id)) : null);
			if (round !== initialization.current) return;
			setFiles(list);
			selectFile(file);
		} catch (error) {
			if (round === initialization.current) setLoadError(error instanceof Error ? error.message : "无法加载图文档");
		} finally {
			if (round === initialization.current) setLoading(false);
		}
	}, [selectFile]);

	useEffect(() => {
		void load();
		return () => {initialization.current += 1;};
	}, [load]);

	const save = useCallback((): Promise<boolean> => {
		window.clearTimeout(saveTimer.current);
		saveTimer.current = undefined;
		if (pendingSave.current) return pendingSave.current;
		if (!draftRef.current || draftRef.current.document === draftRef.current.file) return Promise.resolve(true);
		setSaving(true);
		setSaveError("");
		const flush = async () => {
			while (draftRef.current && draftRef.current.document !== draftRef.current.file) {
				const current = draftRef.current;
				const {document} = current;
				const {saved, incremental} = await saveContent(current.file, document, !!current.incremental);
				const latest = draftRef.current;
				if (latest?.file.id !== current.file.id) return false;
				commitDraft({file: saved, document: latest.document === document ? saved : latest.document, incremental});
				setFiles((items) => items.map((item) => item.id === saved.id ? toSummary(saved) : item));
			}
			return true;
		};
		pendingSave.current = flush().catch((error: unknown) => {
			setSaveError(error instanceof Error ? error.message : "图文档保存失败");
			return false;
		}).finally(() => {
			pendingSave.current = null;
			setSaving(false);
		});
		return pendingSave.current;
	}, [commitDraft]);

	const scheduleSave = useCallback(() => {
		// The active writer already drains edits arriving during a request.
		if (pendingSave.current || saveTimer.current !== undefined) return;
		if (isLocalRunnerService() || window.document.hidden) return void save();
		setSaving(true);
		setSaveError("");
		// Bound the delay even during a continuous stream of changes.
		saveTimer.current = window.setTimeout(() => void save(), 48);
	}, [save]);

	useEffect(() => {
		const flush = () => { if (saveTimer.current !== undefined) void save(); };
		const visibility = () => { if (window.document.hidden) flush(); };
		window.document.addEventListener("visibilitychange", visibility);
		window.addEventListener("beforeunload", flush);
		window.addEventListener("pagehide", flush);
		return () => {
			window.document.removeEventListener("visibilitychange", visibility);
			window.removeEventListener("beforeunload", flush);
			window.removeEventListener("pagehide", flush);
			flush();
		};
	}, [save]);

	const updateTopics = useCallback((update: (current: MindMapTopic[]) => MindMapTopic[]) => {
		const current = draftRef.current;
		if (current?.document.kind !== "mind-map") return;
		const {document} = current;
		const topics = update(document.topics);
		if (topics === document.topics || (topics.length === document.topics.length && topics.every((topic, i) => topic === document.topics[i]))) return;
		commitDraft({...current, document: {...document, topics}});
		scheduleSave();
	}, [commitDraft, scheduleSave]);

	const updateGraph = useCallback((update: (current: FlowGraph) => FlowGraph) => {
		const current = draftRef.current;
		if (current?.document.kind !== "flowchart") return;
		const flow = update(current.document.flow);
		if (flow === current.document.flow) return;
		commitDraft({...current, document: {...current.document, flow}});
		scheduleSave();
	}, [commitDraft, scheduleSave]);

	useEffect(() => guardDraft(() => draftRef.current?.document !== draftRef.current?.file), []);

	const act = async (action: () => Promise<void>) => {
		if (working.current) return;
		working.current = true;
		setBusy(true);
		try {
			await action();
		} catch (error) {
			message.error(error instanceof Error ? error.message : "图文档操作失败");
		} finally {
			working.current = false;
			setBusy(false);
		}
	};

	const activate = (id: string) => void act(async () => {
		if (id === draftRef.current?.file.id || !await save()) return;
		selectFile(unwrap(await mindMaps.get(id)));
	});

	const openCreated = (saved: DiagramDocument) => {
		setFiles((items) => [toSummary(saved), ...items]);
		selectFile(saved);
	};

	const create = (kind: DiagramKind) => void act(async () => {
		if (await save()) openCreated(unwrap(await mindMaps.create({kind})));
	});

	const importFile = (file: File) => void act(async () => {
		if (file.size > DIAGRAM_FILE_LIMIT) throw new Error("JSON 文件大小不能超过 6 MiB");
		let input: unknown;
		try {
			input = JSON.parse(await file.text());
		} catch {
			throw new Error("文件内容不是有效的 JSON");
		}
		if (await save()) openCreated(unwrap(await mindMaps.importFile(input)));
	});

	const download = async (format: DiagramExportFormat, attach = false) => {
		if (exporting) return;
		setExporting(true);
		try {
			// Wait for any editor blur and node measurements before reading the canvas.
			await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			const current = draftRef.current?.document;
			if (!current) return;
			const canvas = contentRef.current?.querySelector<HTMLElement>(".mind-map-canvas") ?? null;
			const blob = await exportDiagram(current, canvas, format, attach);
			if (await downloadDiagramFile(blob, `${current.name}.${format}`) === "failed") return;
			setPdfOptions(false);
		} catch (error) {
			message.error(error instanceof Error ? error.message : "导出失败");
		} finally {
			setExporting(false);
		}
	};

	const submitName = () => {
		const name = nameEntry?.name.trim();
		if (!name || !nameEntry) return;
		const id = nameEntry.id;
		void act(async () => {
			if (!await save()) return;
			const current = draftRef.current?.file.id === id ? draftRef.current.file : files.find((item) => item.id === id);
			if (!current) throw new Error("文档不存在");
			const saved = unwrap(await mindMaps.update(id, {revision: current.revision, name}));
			setFiles((items) => items.map((item) => item.id === id ? toSummary(saved) : item));
			if (draftRef.current?.file.id === id) selectFile(saved);
			setNameEntry(null);
		});
	};

	const remove = () => {
		if (!deleteFile) return;
		void act(async () => {
			if (!await save()) return;
			const {id} = deleteFile;
			const result = await mindMaps.remove(id, draftRef.current?.file.id === id ? draftRef.current.file.revision : deleteFile.revision);
			if (!result.success) throw new Error(result.message || "删除失败");
			const next = files.filter((file) => file.id !== id);
			setFiles(next);
			setDeleteFile(null);
			if (draftRef.current?.file.id === id) {
				selectFile(null);
				if (next[0]) selectFile(unwrap(await mindMaps.get(next[0].id)));
			}
		});
	};

	const saveAsNew = () => void act(async () => {
		const current = draftRef.current;
		if (!current) return;
		const {document} = current;
		const suffix = "（副本）";
		const name = current.file.name.slice(0, MIND_MAP_NAME_LIMIT - suffix.length) + suffix;
		const saved = unwrap(await mindMaps.create(document.kind === "flowchart"
			? {name, kind: document.kind, flow: document.flow} : {name, kind: document.kind, topics: document.topics}));
		openCreated(saved);
	});

	const document = draft?.document;
	const nameLabel = DIAGRAM_LABEL[nameEntry?.kind ?? "mind-map"];
	const saveLabel = saveError ? "保存失败" : saving ? "保存中" : "已保存";
	const saveStatus = (
		<div className="mind-map-save-status">
			<span className="mind-map-status-text" role="status">{saveLabel}</span>
			{saveError ? (
				<Popover title="保存失败" trigger="click" placement="bottomRight" content={
					<div className="mind-map-save-error">
						<div>{saveError}</div>
						<Space wrap>
							<Button size="small" disabled={busy} onClick={() => void save()}>重试保存</Button>
							<Button size="small" disabled={busy} onClick={saveAsNew}>另存为新{DIAGRAM_LABEL[document?.kind ?? "mind-map"]}</Button>
						</Space>
					</div>
				}>
					<button type="button" className="mind-map-save-icon is-error" aria-label="保存失败，查看处理选项">
						<ExclamationCircleOutlined />
					</button>
				</Popover>
			) : (
				<Tooltip title={saveLabel}>
					<span className={`mind-map-save-icon${saving ? " is-saving" : ""}`} aria-hidden="true">
						{saving ? <LoadingOutlined spin /> : <CheckOutlined />}
					</span>
				</Tooltip>
			)}
		</div>
	);
	const canvasProps = {showComments, onToggleComments: () => setShowComments((value) => !value), saveStatus};

	return (
		<div className="mind-map-page">
			{loading ? <Spin /> : loadError ? (
				<Alert type="error" showIcon title={loadError} action={<Button onClick={() => void load()}>重试</Button>} />
			) : (
				<div className="mind-map-workspace">
					<aside className="mind-map-documents" aria-label="脑图和流程图列表">
						<div className="mind-map-new-documents">
							{documentKinds.map((kind) => (
								<Button key={kind} type="primary" icon={<PlusOutlined />} disabled={busy} aria-label={`新建${DIAGRAM_LABEL[kind]}`}
									onClick={() => create(kind)}>{DIAGRAM_LABEL[kind]}</Button>
							))}
						</div>
						<div className="mind-map-new-documents">
							<input ref={importInput} type="file" accept=".json,application/json" aria-label="选择图文档 JSON" hidden
								onChange={(event) => {
									const file = event.currentTarget.files?.[0];
									event.currentTarget.value = "";
									if (file) importFile(file);
								}} />
							<Button icon={<ImportOutlined />} disabled={busy || exporting} onClick={() => importInput.current?.click()}>导入 JSON</Button>
							<Dropdown trigger={["click"]} menu={{items: exportFormats.map((format) => ({key: format, label: format.toUpperCase()})),
								onClick: ({key}) => {
									if (key === "pdf") {
										setIncludeJson(false);
										setPdfOptions(true);
									} else void download(key as DiagramExportFormat);
								}}}>
								<Button icon={<ExportOutlined />} loading={exporting} disabled={!document || busy}>导出</Button>
							</Dropdown>
						</div>
						<div className="mind-map-document-list">
							{files.map((file) => (
								<div key={file.id} className={`mind-map-document${draft?.file.id === file.id ? " is-current" : ""}`}>
									<button type="button" className="mind-map-document-name" title={file.name}
										aria-current={draft?.file.id === file.id ? "true" : undefined} disabled={busy} onClick={() => activate(file.id)}>
										{file.kind === "flowchart" ? <BranchesOutlined /> : <ApartmentOutlined />}
										<span className="mind-map-document-label">{file.name}</span>
									</button>
									<Dropdown trigger={["click"]} menu={{items: [
										{key: "rename", icon: <EditOutlined />, label: "重命名", onClick: () => setNameEntry({id: file.id, name: file.name, kind: file.kind})},
										{key: "delete", icon: <DeleteOutlined />, label: "删除", danger: true, onClick: () => setDeleteFile(file)}
									]}}>
										<Button size="small" type="text" icon={<EllipsisOutlined />} disabled={busy}
											aria-label={`${DIAGRAM_LABEL[file.kind]}操作 ${file.name}`} />
									</Dropdown>
								</div>
							))}
						</div>
					</aside>
					<section ref={contentRef} className="mind-map-document-content" inert={busy} aria-label={draft?.file.name ?? "图文档编辑区"}>
						{document?.kind === "mind-map" && <MindMapCanvas key={document.id} topics={document.topics} updateTopics={updateTopics} {...canvasProps} />}
						{document?.kind === "flowchart" && <FlowChartCanvas key={document.id} graph={document.flow} updateGraph={updateGraph} {...canvasProps} />}
						{!document && <Empty description="请新建或选择脑图、流程图" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
					</section>
				</div>
			)}
			<Modal open={nameEntry !== null} title={`重命名${nameLabel}`}
				onOk={submitName} onCancel={() => setNameEntry(null)} confirmLoading={busy} okText="保存"
				cancelText="取消" okButtonProps={{disabled: !nameEntry?.name.trim()}}>
				<Input aria-label={`${nameLabel}名称`} value={nameEntry?.name ?? ""} maxLength={MIND_MAP_NAME_LIMIT}
					onChange={(event) => setNameEntry((entry) => entry && {...entry, name: event.target.value})} onPressEnter={submitName} />
			</Modal>
			<Modal open={deleteFile !== null} title={`删除「${deleteFile?.name ?? ""}」？`} onOk={remove}
				onCancel={() => setDeleteFile(null)} confirmLoading={busy} okText="删除" cancelText="取消" okButtonProps={{danger: true}} />
			<Modal open={pdfOptions} title="导出 PDF" okText="导出" cancelText="取消" confirmLoading={exporting}
				onOk={() => void download("pdf", includeJson)} onCancel={() => {if (!exporting) setPdfOptions(false);}}>
				<Checkbox checked={includeJson} onChange={(event) => setIncludeJson(event.target.checked)}>附带可编辑 JSON</Checkbox>
				{includeJson && <div className="diagram-export-hint">附件包含全部节点和评论，包括当前折叠或隐藏的内容。</div>}
			</Modal>
		</div>
	);
}
