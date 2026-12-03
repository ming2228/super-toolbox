import {useCallback, useEffect, useRef, useState} from "react";
import {DeleteOutlined, EditOutlined, EllipsisOutlined, PlusOutlined} from "@ant-design/icons";
import {Alert, Button, Dropdown, Empty, Flex, Input, Modal, Space, Spin, Typography, message} from "antd";
import MindMapCanvas from "../components/MindMapCanvas.tsx";
import mindMaps from "../http/mindMap.ts";
import {
	MIND_MAP_NAME_LIMIT, MIND_MAP_STORAGE_KEY, newMindMap, parseMindMap,
	type MindMapDocument, type MindMapSummary, type MindMapTopic
} from "../../../shared/mindMap.ts";
import "./MindMapPage.css";

const ACTIVE_ID = "node-tools:mind-map:active";
const MIGRATED_KEY = "node-tools:mind-map:sqlite-migrated";

type Draft = {file: MindMapDocument; topics: MindMapTopic[]};
type NameEntry = {id?: string; name: string};

function readLocal(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function remember(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {
		// The document is already on the server.
	}
}

function unwrap<T>(result: AppClient.Result<T>): T {
	if (!result.success || result.result == null) throw new Error(result.message || "脑图数据操作失败");
	return result.result;
}

function toSummary({id, name, revision, updatedAt}: MindMapDocument): MindMapSummary {
	return {id, name, revision, updatedAt};
}

async function migrateLegacy(): Promise<MindMapDocument | null> {
	if (readLocal(MIGRATED_KEY)) return null;
	const topics = parseMindMap(readLocal(MIND_MAP_STORAGE_KEY));
	const originalRoot = topics[0]!;
	if (topics.length === 1 && originalRoot.label === newMindMap()[0]!.label && !originalRoot.offset) return null;
	const saved = unwrap(await mindMaps.migrate(topics));
	remember(MIGRATED_KEY, "1");
	return saved;
}

export default function MindMapPage() {
	const [files, setFiles] = useState<MindMapSummary[]>([]);
	const [draft, setDraft] = useState<Draft | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState("");
	const [busy, setBusy] = useState(false);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState("");
	const [nameEntry, setNameEntry] = useState<NameEntry | null>(null);
	const [deleteFile, setDeleteFile] = useState<MindMapSummary | null>(null);
	const draftRef = useRef<Draft | null>(null);
	const pendingSave = useRef<Promise<boolean> | null>(null);
	const working = useRef(false);
	const initialization = useRef(0);

	const commitDraft = useCallback((current: Draft | null) => {
		draftRef.current = current;
		setDraft(current);
	}, []);

	const selectFile = useCallback((file: MindMapDocument | null) => {
		commitDraft(file ? {file, topics: file.topics} : null);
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
			if (round === initialization.current) setLoadError(error instanceof Error ? error.message : "无法加载脑图");
		} finally {
			if (round === initialization.current) setLoading(false);
		}
	}, [selectFile]);

	useEffect(() => {
		void load();
		return () => {initialization.current += 1;};
	}, [load]);

	const save = useCallback((): Promise<boolean> => {
		if (pendingSave.current) return pendingSave.current;
		if (!draftRef.current || draftRef.current.topics === draftRef.current.file.topics) return Promise.resolve(true);
		setSaving(true);
		setSaveError("");
		const flush = async () => {
			while (draftRef.current && draftRef.current.topics !== draftRef.current.file.topics) {
				const current = draftRef.current;
				const saved = unwrap(await mindMaps.update(current.file.id, {
					revision: current.file.revision, topics: current.topics
				}));
				const latest = draftRef.current;
				if (latest?.file.id !== current.file.id) return false;
				commitDraft({file: saved, topics: latest.topics === current.topics ? saved.topics : latest.topics});
				setFiles((items) => items.map((item) => item.id === saved.id ? toSummary(saved) : item));
			}
			return true;
		};
		pendingSave.current = flush().catch((error: unknown) => {
			setSaveError(error instanceof Error ? error.message : "脑图保存失败");
			return false;
		}).finally(() => {
			pendingSave.current = null;
			setSaving(false);
		});
		return pendingSave.current;
	}, [commitDraft]);

	const updateTopics = useCallback((update: (current: MindMapTopic[]) => MindMapTopic[]) => {
		const current = draftRef.current;
		if (!current) return;
		const topics = update(current.topics);
		if (topics === current.topics || (topics.length === current.topics.length && topics.every((topic, i) => topic === current.topics[i]))) return;
		commitDraft({...current, topics});
		void save();
	}, [commitDraft, save]);

	const dirty = Boolean(draft && draft.topics !== draft.file.topics);
	useEffect(() => {
		if (!dirty) return;
		const preventLoss = (event: BeforeUnloadEvent) => {
			if (draftRef.current?.topics === draftRef.current?.file.topics) return;
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", preventLoss);
		return () => window.removeEventListener("beforeunload", preventLoss);
	}, [dirty]);

	const act = async (action: () => Promise<void>) => {
		if (working.current) return;
		working.current = true;
		setBusy(true);
		try {
			await action();
		} catch (error) {
			message.error(error instanceof Error ? error.message : "脑图操作失败");
		} finally {
			working.current = false;
			setBusy(false);
		}
	};

	const activate = (id: string) => void act(async () => {
		if (id === draftRef.current?.file.id || !await save()) return;
		selectFile(unwrap(await mindMaps.get(id)));
	});

	const submitName = () => {
		const name = nameEntry?.name.trim();
		if (!name || !nameEntry) return;
		const id = nameEntry.id;
		void act(async () => {
			if (!await save()) return;
			if (id) {
				const current = draftRef.current?.file.id === id ? draftRef.current.file : files.find((item) => item.id === id);
				if (!current) throw new Error("脑图不存在");
				const saved = unwrap(await mindMaps.update(id, {revision: current.revision, name}));
				setFiles((items) => items.map((item) => item.id === id ? toSummary(saved) : item));
				if (draftRef.current?.file.id === id) selectFile(saved);
			} else {
				const saved = unwrap(await mindMaps.create(name));
				setFiles((items) => [toSummary(saved), ...items]);
				selectFile(saved);
			}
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
		const suffix = "（副本）";
		const saved = unwrap(await mindMaps.create(current.file.name.slice(0, MIND_MAP_NAME_LIMIT - suffix.length) + suffix, current.topics));
		setFiles((items) => [toSummary(saved), ...items]);
		selectFile(saved);
	});

	return (
		<div className="mind-map-page">
			<Flex align="center" justify="space-between" className="mind-map-heading">
				<Typography.Title level={4}>脑图</Typography.Title>
				{draft && <Typography.Text type={saveError ? "danger" : "secondary"} aria-live="polite">
					{saveError ? "保存失败" : saving ? "保存中…" : "已保存"}
				</Typography.Text>}
			</Flex>
			{saveError && <Alert type="error" showIcon title={saveError}
				action={<Space>
					<Button size="small" disabled={busy} onClick={() => void save()}>重试保存</Button>
					<Button size="small" disabled={busy} onClick={saveAsNew}>另存为新脑图</Button>
				</Space>} />}
			{loading ? <Spin /> : loadError ? (
				<Alert type="error" showIcon title={loadError} action={<Button onClick={() => void load()}>重试</Button>} />
			) : (
				<div className="mind-map-workspace">
					<aside className="mind-map-documents" aria-label="脑图列表">
						<Button type="primary" icon={<PlusOutlined />} disabled={busy}
							onClick={() => setNameEntry({name: "新建脑图"})}>新建脑图</Button>
						<div className="mind-map-document-list">
							{files.map((file) => (
								<div key={file.id} className={`mind-map-document${draft?.file.id === file.id ? " is-current" : ""}`}>
									<button type="button" className="mind-map-document-name" title={file.name}
										aria-current={draft?.file.id === file.id ? "true" : undefined} disabled={busy} onClick={() => activate(file.id)}>
										{file.name}
									</button>
									<Dropdown trigger={["click"]} menu={{items: [
										{key: "rename", icon: <EditOutlined />, label: "重命名", onClick: () => setNameEntry({id: file.id, name: file.name})},
										{key: "delete", icon: <DeleteOutlined />, label: "删除", danger: true, onClick: () => setDeleteFile(file)}
									]}}>
										<Button size="small" type="text" icon={<EllipsisOutlined />} disabled={busy}
											aria-label={`脑图操作 ${file.name}`} />
									</Dropdown>
								</div>
							))}
						</div>
					</aside>
					<section className="mind-map-document-content" inert={busy} aria-label={draft?.file.name ?? "脑图编辑区"}>
						{draft ? <MindMapCanvas key={draft.file.id} topics={draft.topics} updateTopics={updateTopics} />
							: <Empty description="请新建或选择一份脑图" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
					</section>
				</div>
			)}
			<Modal open={nameEntry !== null} title={nameEntry?.id ? "重命名脑图" : "新建脑图"}
				onOk={submitName} onCancel={() => setNameEntry(null)} confirmLoading={busy} okText={nameEntry?.id ? "保存" : "创建"}
				cancelText="取消" okButtonProps={{disabled: !nameEntry?.name.trim()}}>
				<Input aria-label="脑图名称" value={nameEntry?.name ?? ""} maxLength={MIND_MAP_NAME_LIMIT}
					onChange={(event) => setNameEntry((entry) => entry && {...entry, name: event.target.value})} onPressEnter={submitName} />
			</Modal>
			<Modal open={deleteFile !== null} title={`删除「${deleteFile?.name ?? ""}」？`} onOk={remove}
				onCancel={() => setDeleteFile(null)} confirmLoading={busy} okText="删除" cancelText="取消" okButtonProps={{danger: true}} />
		</div>
	);
}
