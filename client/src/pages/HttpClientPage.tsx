import {useCallback, useEffect, useMemo, useState, type Key} from "react";
import {
	Button,
	Checkbox,
	Descriptions,
	Dropdown,
	Empty,
	Flex,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Radio,
	Select,
	Space,
	Switch,
	Table,
	Tabs,
	Tree,
	Typography,
	Upload,
	message
} from "antd";
import type {DataNode} from "antd/es/tree";
import type {MenuProps} from "antd";
import type {UploadFile} from "antd/es/upload/interface";
import {
	DeleteOutlined,
	ExportOutlined,
	FolderAddOutlined,
	ImportOutlined,
	PlusOutlined,
	SendOutlined,
	UploadOutlined
} from "@ant-design/icons";
import httpClient, {
	HTTP_METHODS,
	type HttpAuthMode,
	type HttpBodyMode,
	type HttpCollection,
	type HttpEnvironment,
	type HttpFolder,
	type HttpKvItem,
	type HttpMethod,
	type HttpRequest,
	type HttpRequestSummary,
	type HttpSendResult,
	type HttpZipAction,
	type HttpZipDecision,
	type HttpZipPreviewItem
} from "../http/httpClient.ts";
import {isVaultLockedMessage} from "../utils/vaultLocked.ts";

const {DirectoryTree} = Tree;
const {TextArea, Password} = Input;
const {Paragraph, Text, Title} = Typography;

type NodeKind = "collection" | "folder" | "request";

function nodeKey(kind: NodeKind, id: string) {
	return `${kind}:${id}`;
}

function parseKey(key: string): {kind: NodeKind; id: string} {
	const idx = key.indexOf(":");
	return {kind: key.slice(0, idx) as NodeKind, id: key.slice(idx + 1)};
}

function showError(res: {message?: string; vaultLocked?: boolean}, fallback: string) {
	if (res.vaultLocked || isVaultLockedMessage(res.message || fallback)) return;
	message.error(res.message || fallback);
}

function emptyKv(): HttpKvItem[] {
	return [{key: "", value: "", enabled: true}];
}

function zipFilename() {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `http-client-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.zip`;
}

function downloadBase64Zip(base64: string) {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	const blob = new Blob([bytes], {type: "application/zip"});
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = zipFilename();
	a.click();
	URL.revokeObjectURL(url);
}

function readFileAsBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const result = String(reader.result ?? "");
			const comma = result.indexOf(",");
			resolve(comma >= 0 ? result.slice(comma + 1) : result);
		};
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

type CollectionTree = {
	folders: HttpFolder[];
	requests: HttpRequestSummary[];
};

type NameModal =
	| {mode: "createCollection"}
	| {mode: "renameCollection"; id: string; name: string}
	| {mode: "createFolder"; collectionId: string; parentId: string | null}
	| {mode: "createRequest"; collectionId: string; folderId: string | null}
	| {mode: "renameRequest"; id: string; name: string};

function KvEditor({
	items,
	onChange
}: {
	items: HttpKvItem[];
	onChange: (next: HttpKvItem[]) => void;
}) {
	const update = (index: number, patch: Partial<HttpKvItem>) => {
		onChange(items.map((row, i) => (i === index ? {...row, ...patch} : row)));
	};
	return (
		<div>
			{items.map((row, i) => (
				<Flex key={i} gap={8} align="center" style={{marginBottom: 8}}>
					<Checkbox
						checked={row.enabled !== false}
						onChange={(e) => update(i, {enabled: e.target.checked})}
					/>
					<Input
						placeholder="Key"
						value={row.key}
						onChange={(e) => update(i, {key: e.target.value})}
					/>
					<Input
						placeholder="Value"
						value={row.value}
						onChange={(e) => update(i, {value: e.target.value})}
					/>
					<Button
						type="text"
						icon={<DeleteOutlined />}
						onClick={() => onChange(items.filter((_, idx) => idx !== i))}
					/>
				</Flex>
			))}
			<Button type="dashed" block icon={<PlusOutlined />} onClick={() => onChange([...items, ...emptyKv()])}>
				添加
			</Button>
		</div>
	);
}

export default function HttpClientPage() {
	const [collections, setCollections] = useState<HttpCollection[]>([]);
	const [trees, setTrees] = useState<Record<string, CollectionTree>>({});
	const [environments, setEnvironments] = useState<HttpEnvironment[]>([]);
	const [activeEnvId, setActiveEnvId] = useState<string | null>(null);
	const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
	const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);
	const [draft, setDraft] = useState<HttpRequest | null>(null);
	const [sending, setSending] = useState(false);
	const [response, setResponse] = useState<HttpSendResult | null>(null);
	const [multipartFiles, setMultipartFiles] = useState<{field: string; file: File}[]>([]);
	const [nameModal, setNameModal] = useState<NameModal | null>(null);
	const [nameSubmitting, setNameSubmitting] = useState(false);
	const [nameForm] = Form.useForm<{name: string}>();

	const [exportOpen, setExportOpen] = useState(false);
	const [exportSubmitting, setExportSubmitting] = useState(false);
	const [exportForm] = Form.useForm<{
		collectionIds: string[];
		environmentIds: string[];
		password: string;
		confirmPassword: string;
	}>();

	const [importOpen, setImportOpen] = useState(false);
	const [importSubmitting, setImportSubmitting] = useState(false);
	const [importStep, setImportStep] = useState<1 | 2>(1);
	const [importBase64, setImportBase64] = useState("");
	const [importPassword, setImportPassword] = useState("");
	const [importFileList, setImportFileList] = useState<UploadFile[]>([]);
	const [previewCollections, setPreviewCollections] = useState<HttpZipPreviewItem[]>([]);
	const [previewEnvironments, setPreviewEnvironments] = useState<HttpZipPreviewItem[]>([]);
	const [importActions, setImportActions] = useState<Record<string, HttpZipAction>>({});
	const [importSuffix, setImportSuffix] = useState("");
	const [importForm] = Form.useForm<{password: string}>();

	const [envModalOpen, setEnvModalOpen] = useState(false);
	const [envName, setEnvName] = useState("");
	const [varRows, setVarRows] = useState<
		{key: string; value: string; isSecret: boolean; hasValue?: boolean}[]
	>([]);
	const [originalEnvKeys, setOriginalEnvKeys] = useState<string[]>([]);
	const [mockPortDraft, setMockPortDraft] = useState<number | null>(null);
	const [colVarsOpen, setColVarsOpen] = useState(false);
	const [colVarRows, setColVarRows] = useState<
		{key: string; value: string; isSecret: boolean; hasValue?: boolean}[]
	>([]);
	const [originalColKeys, setOriginalColKeys] = useState<string[]>([]);

	const selectedCollection = collections.find((c) => c.id === selectedCollectionId) ?? null;

	const loadAll = useCallback(async () => {
		const [colRes, envRes] = await Promise.all([
			httpClient.listCollections(),
			httpClient.listEnvironments()
		]);
		if (colRes.code !== 200 || !colRes.result) {
			showError(colRes, "加载集合失败");
			return;
		}
		if (envRes.code !== 200 || !envRes.result) {
			showError(envRes, "加载环境失败");
			return;
		}
		setCollections(colRes.result);
		setEnvironments(envRes.result.environments);
		setActiveEnvId(envRes.result.activeId);
		const nextTrees: Record<string, CollectionTree> = {};
		await Promise.all(
			colRes.result.map(async (col) => {
				const treeRes = await httpClient.getTree(col.id);
				if (treeRes.code === 200 && treeRes.result) nextTrees[col.id] = treeRes.result;
			})
		);
		setTrees(nextTrees);
	}, []);

	useEffect(() => {
		void loadAll();
	}, [loadAll]);

	useEffect(() => {
		setMockPortDraft(null);
	}, [selectedCollectionId]);

	const openRequest = async (id: string) => {
		const res = await httpClient.getRequest(id);
		if (res.code === 200 && res.result) {
			setSelectedRequestId(id);
			setDraft(res.result);
			setSelectedCollectionId(res.result.collectionId);
			setResponse(null);
			setMultipartFiles([]);
		} else {
			showError(res, "加载请求失败");
		}
	};

	const patchDraft = (patch: Partial<HttpRequest>) => {
		setDraft((prev) => (prev ? {...prev, ...patch} : prev));
	};

	const handleSelect = (_keys: Key[], info: {node: DataNode}) => {
		const {kind, id} = parseKey(String(info.node.key));
		if (kind === "collection") {
			setSelectedCollectionId(id);
		} else if (kind === "folder") {
			const folder = Object.values(trees)
				.flatMap((t) => t.folders)
				.find((f) => f.id === id);
			if (folder) setSelectedCollectionId(folder.collectionId);
		} else {
			void openRequest(id);
		}
	};

	const handleNameOk = async () => {
		if (!nameModal) return;
		const {name} = await nameForm.validateFields();
		setNameSubmitting(true);
		try {
			let res;
			switch (nameModal.mode) {
				case "createCollection":
					res = await httpClient.createCollection(name);
					break;
				case "renameCollection":
					res = await httpClient.patchCollection(nameModal.id, {name});
					break;
				case "createFolder":
					res = await httpClient.createFolder({
						collectionId: nameModal.collectionId,
						parentId: nameModal.parentId,
						name
					});
					break;
				case "createRequest":
					res = await httpClient.createRequest({
						collectionId: nameModal.collectionId,
						folderId: nameModal.folderId,
						name,
						method: "GET",
						url: ""
					});
					break;
				case "renameRequest":
					res = await httpClient.updateRequest(nameModal.id, {name});
					break;
			}
			if (res.code === 200) {
				message.success("已保存");
				setNameModal(null);
				await loadAll();
				if (nameModal.mode === "createRequest" && res.result) {
					await openRequest(res.result.id);
				}
			} else {
				showError(res, "操作失败");
			}
		} finally {
			setNameSubmitting(false);
		}
	};

	const handleDelete = async (kind: NodeKind, id: string) => {
		const res =
			kind === "collection"
				? await httpClient.deleteCollection(id)
				: kind === "folder"
					? await httpClient.deleteFolder(id)
					: await httpClient.deleteRequest(id);
		if (res.code === 200) {
			message.success("已删除");
			if (kind === "request" && id === selectedRequestId) {
				setSelectedRequestId(null);
				setDraft(null);
			}
			if (kind === "collection" && id === selectedCollectionId) setSelectedCollectionId(null);
			await loadAll();
		} else {
			showError(res, "删除失败");
		}
	};

	const handleMock = async (collectionId: string, enabled: boolean, port?: number) => {
		const col = collections.find((c) => c.id === collectionId);
		const res = await httpClient.patchCollection(collectionId, {
			mockEnabled: enabled,
			mockPort: port ?? col?.mockPort
		});
		if (res.code === 200 && res.result) {
			setCollections((prev) => prev.map((c) => (c.id === res.result!.id ? res.result! : c)));
			setSelectedCollectionId(collectionId);
			setMockPortDraft(null);
		} else {
			showError(res, "Mock 设置失败");
		}
	};

	const handleEnvChange = async (id: string | null) => {
		setActiveEnvId(id);
		const res = await httpClient.setActiveEnvironment(id);
		if (res.code !== 200) showError(res, "切换环境失败");
	};

	const sendDraftPayload = () => {
		if (!draft) return null;
		return {
			id: draft.id,
			environmentId: activeEnvId,
			name: draft.name,
			method: draft.method,
			url: draft.url,
			query: draft.query,
			headers: draft.headers,
			bodyMode: draft.bodyMode,
			bodyText: draft.bodyText,
			authMode: draft.authMode,
			auth: draft.auth,
			preScript: draft.preScript,
			postScript: draft.postScript,
			description: draft.description,
			timeoutMs: draft.timeoutMs
		};
	};

	const handleSend = async () => {
		const payload = sendDraftPayload();
		if (!payload) return;
		setSending(true);
		try {
			const files = draft?.bodyMode === "multipart" ? multipartFiles : undefined;
			const res = await httpClient.send(payload, files);
			if (res.code === 200 && res.result) {
				setResponse(res.result);
			} else {
				showError(res, "发送失败");
			}
		} finally {
			setSending(false);
		}
	};

	const handleSaveExample = async () => {
		if (!draft || !response) return;
		const res = await httpClient.updateRequest(draft.id, {
			exampleStatus: response.status,
			exampleHeaders: response.headers,
			exampleBody: response.body
		});
		if (res.code === 200 && res.result) {
			setDraft(res.result);
			message.success("已保存为示例");
		} else {
			showError(res, "保存示例失败");
		}
	};

	const handleExport = async () => {
		try {
			const values = await exportForm.validateFields();
			setExportSubmitting(true);
			try {
				const res = await httpClient.exportZip(values);
				if (res.code === 200 && res.result?.base64) {
					downloadBase64Zip(res.result.base64);
					message.success("已导出");
					setExportOpen(false);
					exportForm.resetFields();
				} else {
					showError(res, "导出失败");
				}
			} finally {
				setExportSubmitting(false);
			}
		} catch {
			// validation
		}
	};

	const previewKey = (kind: "collection" | "environment", name: string) => `${kind}:${name}`;

	const handlePreview = async () => {
		try {
			const {password} = await importForm.validateFields();
			if (!importBase64) {
				message.error("请选择 zip 文件");
				return;
			}
			setImportSubmitting(true);
			try {
				const res = await httpClient.previewImport({base64: importBase64, password});
				if (res.code === 200 && res.result) {
					const next: Record<string, HttpZipAction> = {};
					for (const item of res.result.collections) {
						next[previewKey("collection", item.name)] = item.conflict ? "skip" : "create";
					}
					for (const item of res.result.environments) {
						next[previewKey("environment", item.name)] = item.conflict ? "skip" : "create";
					}
					setPreviewCollections(res.result.collections);
					setPreviewEnvironments(res.result.environments);
					setImportActions(next);
					setImportPassword(password);
					setImportStep(2);
				} else {
					showError(res, "预览失败");
				}
			} finally {
				setImportSubmitting(false);
			}
		} catch {
			// validation
		}
	};

	const handleCommit = async () => {
		const items: {kind: "collection" | "environment"; item: HttpZipPreviewItem}[] = [
			...previewCollections.map((item) => ({kind: "collection" as const, item})),
			...previewEnvironments.map((item) => ({kind: "environment" as const, item}))
		];
		const decisions: HttpZipDecision[] = [];
		for (const {kind, item} of items) {
			const action = importActions[previewKey(kind, item.name)] ?? (item.conflict ? "skip" : "create");
			if (action === "rename") {
				if (!importSuffix.trim()) {
					message.error("请填写改名后缀");
					return;
				}
				decisions.push({kind, name: item.name, action, suffix: importSuffix});
			} else {
				decisions.push({kind, name: item.name, action});
			}
		}
		setImportSubmitting(true);
		try {
			const res = await httpClient.commitImport({
				base64: importBase64,
				password: importPassword,
				decisions
			});
			if (res.code === 200) {
				message.success("导入成功");
				setImportOpen(false);
				setImportStep(1);
				setImportBase64("");
				setImportFileList([]);
				await loadAll();
			} else {
				showError(res, "导入失败");
			}
		} finally {
			setImportSubmitting(false);
		}
	};

	const openEnvModal = async () => {
		if (!activeEnvId) {
			setEnvModalOpen(true);
			setVarRows([]);
			setOriginalEnvKeys([]);
			return;
		}
		const res = await httpClient.listEnvVars(activeEnvId);
		if (res.code === 200 && res.result) {
			setVarRows(
				res.result.map((v) => ({
					key: v.key,
					value: v.value ?? "",
					isSecret: v.isSecret,
					hasValue: v.hasValue
				}))
			);
			setOriginalEnvKeys(res.result.map((v) => v.key));
			setEnvModalOpen(true);
		} else {
			showError(res, "加载变量失败");
		}
	};

	const saveEnvVars = async () => {
		if (!activeEnvId) return;
		const kept = new Set(varRows.filter((r) => r.key.trim()).map((r) => r.key.trim()));
		for (const key of originalEnvKeys) {
			if (!kept.has(key)) {
				const del = await httpClient.deleteEnvVar(activeEnvId, key);
				if (del.code !== 200) {
					showError(del, "删除变量失败");
					return;
				}
			}
		}
		const res = await httpClient.putEnvVars(
			activeEnvId,
			varRows.filter((r) => r.key.trim()).filter((r) => !(r.isSecret && r.value === ""))
		);
		if (res.code === 200) {
			message.success("变量已保存");
			setEnvModalOpen(false);
		} else {
			showError(res, "保存变量失败");
		}
	};

	const openColVarsModal = async () => {
		if (!selectedCollectionId) return;
		const res = await httpClient.listCollectionVars(selectedCollectionId);
		if (res.code === 200 && res.result) {
			setColVarRows(
				res.result.map((v) => ({
					key: v.key,
					value: v.value ?? "",
					isSecret: v.isSecret,
					hasValue: v.hasValue
				}))
			);
			setOriginalColKeys(res.result.map((v) => v.key));
			setColVarsOpen(true);
		} else {
			showError(res, "加载集合变量失败");
		}
	};

	const saveColVars = async () => {
		if (!selectedCollectionId) return;
		const kept = new Set(colVarRows.filter((r) => r.key.trim()).map((r) => r.key.trim()));
		for (const key of originalColKeys) {
			if (!kept.has(key)) {
				const del = await httpClient.deleteCollectionVar(selectedCollectionId, key);
				if (del.code !== 200) {
					showError(del, "删除变量失败");
					return;
				}
			}
		}
		const res = await httpClient.putCollectionVars(
			selectedCollectionId,
			colVarRows.filter((r) => r.key.trim()).filter((r) => !(r.isSecret && r.value === ""))
		);
		if (res.code === 200) {
			message.success("集合变量已保存");
			setColVarsOpen(false);
		} else {
			showError(res, "保存集合变量失败");
		}
	};

	const handleCookieAuto = async (cookieAuto: boolean) => {
		if (!activeEnvId) return;
		const res = await httpClient.patchEnvironment(activeEnvId, {cookieAuto});
		if (res.code === 200 && res.result) {
			setEnvironments((prev) => prev.map((e) => (e.id === res.result!.id ? res.result! : e)));
		} else {
			showError(res, "更新 Cookie 设置失败");
		}
	};

	const handleClearCookies = async () => {
		if (!activeEnvId) return;
		const res = await httpClient.patchCookies(activeEnvId, {clear: true});
		if (res.code === 200) {
			message.success("已清空 Cookie");
		} else {
			showError(res, "清空 Cookie 失败");
		}
	};

	const createEnv = async () => {
		if (!envName.trim()) return;
		const res = await httpClient.createEnvironment(envName.trim());
		if (res.code === 200 && res.result) {
			setEnvName("");
			await handleEnvChange(res.result.id);
			await loadAll();
			message.success("已创建环境");
		} else {
			showError(res, "创建环境失败");
		}
	};

	const treeData = useMemo<DataNode[]>(() => {
		const buildFolder = (collectionId: string, parentId: string | null): DataNode[] => {
			const tree = trees[collectionId] ?? {folders: [], requests: []};
			const childFolders = tree.folders.filter((f) => f.parentId === parentId);
			const childReqs = tree.requests.filter((r) => r.folderId === parentId);
			return [
				...childFolders.map((f) => ({
					key: nodeKey("folder", f.id),
					title: f.name,
					isLeaf: false,
					children: buildFolder(collectionId, f.id)
				})),
				...childReqs.map((r) => ({
					key: nodeKey("request", r.id),
					title: `${r.method} ${r.name}`,
					isLeaf: true
				}))
			];
		};
		return collections.map((c) => ({
			key: nodeKey("collection", c.id),
			title: c.name,
			isLeaf: false,
			children: buildFolder(c.id, null)
		}));
	}, [collections, trees]);

	const collectionMenu = (col: HttpCollection): MenuProps["items"] => [
		{
			key: "folder",
			label: "新建文件夹",
			onClick: () => {
				setNameModal({mode: "createFolder", collectionId: col.id, parentId: null});
				nameForm.setFieldsValue({name: ""});
			}
		},
		{
			key: "request",
			label: "新建请求",
			onClick: () => {
				setNameModal({mode: "createRequest", collectionId: col.id, folderId: null});
				nameForm.setFieldsValue({name: ""});
			}
		},
		{
			key: "rename",
			label: "重命名",
			onClick: () => {
				setNameModal({mode: "renameCollection", id: col.id, name: col.name});
				nameForm.setFieldsValue({name: col.name});
			}
		},
		{
			key: "mock",
			label: col.mockEnabled ? "关闭 Mock" : "开启 Mock",
			onClick: () => void handleMock(col.id, !col.mockEnabled)
		},
		{type: "divider"},
		{
			key: "delete",
			label: (
				<Popconfirm title="删除该集合？" okButtonProps={{danger: true}} onConfirm={() => void handleDelete("collection", col.id)}>
					<span onClick={(e) => e.stopPropagation()}>删除</span>
				</Popconfirm>
			)
		}
	];

	const renderTitle = (node: DataNode) => {
		const {kind, id} = parseKey(String(node.key));
		const title = String(node.title ?? "");
		if (kind === "collection") {
			const col = collections.find((c) => c.id === id);
			return (
				<Dropdown trigger={["contextMenu"]} menu={{items: col ? collectionMenu(col) : []}}>
					<span>{title}</span>
				</Dropdown>
			);
		}
		const items: MenuProps["items"] =
			kind === "folder"
				? [
						{
							key: "folder",
							label: "新建子文件夹",
							onClick: () => {
								const folder = Object.values(trees)
									.flatMap((t) => t.folders)
									.find((f) => f.id === id);
								if (!folder) return;
								setNameModal({
									mode: "createFolder",
									collectionId: folder.collectionId,
									parentId: folder.id
								});
								nameForm.setFieldsValue({name: ""});
							}
						},
						{
							key: "request",
							label: "新建请求",
							onClick: () => {
								const folder = Object.values(trees)
									.flatMap((t) => t.folders)
									.find((f) => f.id === id);
								if (!folder) return;
								setNameModal({
									mode: "createRequest",
									collectionId: folder.collectionId,
									folderId: folder.id
								});
								nameForm.setFieldsValue({name: ""});
							}
						},
						{
							key: "delete",
							label: (
								<Popconfirm title="删除该文件夹？" okButtonProps={{danger: true}} onConfirm={() => void handleDelete("folder", id)}>
									<span onClick={(e) => e.stopPropagation()}>删除</span>
								</Popconfirm>
							)
						}
					]
				: [
						{
							key: "rename",
							label: "重命名",
							onClick: () => {
								setNameModal({mode: "renameRequest", id, name: title});
								nameForm.setFieldsValue({name: draft?.id === id ? draft.name : title.replace(/^[A-Z]+\s/, "")});
							}
						},
						{
							key: "delete",
							label: (
								<Popconfirm title="删除该请求？" okButtonProps={{danger: true}} onConfirm={() => void handleDelete("request", id)}>
									<span onClick={(e) => e.stopPropagation()}>删除</span>
								</Popconfirm>
							)
						}
					];
		return (
			<Dropdown trigger={["contextMenu"]} menu={{items}}>
				<span>{title}</span>
			</Dropdown>
		);
	};

	const docsTab = draft ? (
		<div>
			<Title level={5}>{draft.name}</Title>
			<Paragraph>{draft.description || "无描述"}</Paragraph>
			<Paragraph>
				<Text strong>Method</Text> {draft.method}
			</Paragraph>
			<Paragraph>
				<Text strong>URL</Text> {draft.url || "—"}
			</Paragraph>
			<Paragraph>
				<Text strong>Headers</Text>
			</Paragraph>
			<pre className="http-client-pre">{JSON.stringify(draft.headers, null, 2)}</pre>
			<Paragraph>
				<Text strong>Body</Text> ({draft.bodyMode})
			</Paragraph>
			<pre className="http-client-pre">{draft.bodyText || "—"}</pre>
			<Paragraph>
				<Text strong>Example</Text> {draft.exampleStatus ?? "—"}
			</Paragraph>
			<pre className="http-client-pre">
				{draft.exampleHeaders ? JSON.stringify(draft.exampleHeaders, null, 2) : ""}
				{draft.exampleBody ? `\n${draft.exampleBody}` : "—"}
			</pre>
		</div>
	) : null;

	const previewRows = [
		...previewCollections.map((item) => ({kind: "collection" as const, ...item})),
		...previewEnvironments.map((item) => ({kind: "environment" as const, ...item}))
	];

	return (
		<div className="http-client-page">
			<Flex className="http-client-page-body" gap={12}>
				<div className="http-client-tree">
					<Space style={{marginBottom: 8}} wrap>
						<Button
							size="small"
							icon={<PlusOutlined />}
							onClick={() => {
								setNameModal({mode: "createCollection"});
								nameForm.setFieldsValue({name: ""});
							}}
						>
							集合
						</Button>
						<Button
							size="small"
							icon={<FolderAddOutlined />}
							disabled={!selectedCollectionId}
							onClick={() => {
								if (!selectedCollectionId) return;
								setNameModal({mode: "createFolder", collectionId: selectedCollectionId, parentId: null});
								nameForm.setFieldsValue({name: ""});
							}}
						>
							文件夹
						</Button>
						<Button
							size="small"
							disabled={!selectedCollectionId}
							onClick={() => {
								if (!selectedCollectionId) return;
								setNameModal({mode: "createRequest", collectionId: selectedCollectionId, folderId: null});
								nameForm.setFieldsValue({name: ""});
							}}
						>
							请求
						</Button>
					</Space>
					{selectedCollection ? (
						<Flex gap={8} align="center" style={{marginBottom: 8}} wrap>
							<Switch
								size="small"
								checked={selectedCollection.mockEnabled}
								onChange={(v) =>
									void handleMock(
										selectedCollection.id,
										v,
										mockPortDraft ?? selectedCollection.mockPort
									)
								}
							/>
							<Text type="secondary">Mock</Text>
							<InputNumber
								size="small"
								min={1}
								max={65535}
								value={mockPortDraft ?? selectedCollection.mockPort}
								onChange={(v) => {
									if (typeof v === "number") setMockPortDraft(v);
								}}
								onBlur={() => {
									const port = mockPortDraft ?? selectedCollection.mockPort;
									if (port === selectedCollection.mockPort) return;
									void handleMock(selectedCollection.id, selectedCollection.mockEnabled, port);
								}}
							/>
							<Button size="small" onClick={() => void openColVarsModal()}>
								集合变量
							</Button>
						</Flex>
					) : null}
					{treeData.length === 0 ? (
						<Empty description="暂无集合" />
					) : (
						<DirectoryTree
							treeData={treeData}
							titleRender={renderTitle}
							onSelect={handleSelect}
							selectedKeys={
								selectedRequestId
									? [nodeKey("request", selectedRequestId)]
									: selectedCollectionId
										? [nodeKey("collection", selectedCollectionId)]
										: []
							}
							defaultExpandAll
						/>
					)}
				</div>
				<div className="http-client-main">
					<Flex className="http-client-toolbar" justify="space-between" align="center" gap={8}>
						<Space>
							<Select
								allowClear
								placeholder="环境"
								style={{width: 180}}
								value={activeEnvId}
								onChange={(v) => void handleEnvChange(v ?? null)}
								options={environments.map((e) => ({value: e.id, label: e.name}))}
							/>
							<Button size="small" onClick={() => void openEnvModal()}>
								变量
							</Button>
						</Space>
						<Space>
							<Button icon={<ExportOutlined />} onClick={() => setExportOpen(true)}>
								导出
							</Button>
							<Button icon={<ImportOutlined />} onClick={() => setImportOpen(true)}>
								导入
							</Button>
						</Space>
					</Flex>
					<div className="http-client-editor">
						{draft ? (
							<>
								<Flex gap={8} style={{marginBottom: 8}}>
									<Select
										value={draft.method}
										style={{width: 110}}
										onChange={(v: HttpMethod) => patchDraft({method: v})}
										options={HTTP_METHODS.map((m) => ({value: m, label: m}))}
									/>
									<Input
										value={draft.url}
										placeholder="URL"
										onChange={(e) => patchDraft({url: e.target.value})}
									/>
									<InputNumber
										min={1}
										max={120000}
										value={draft.timeoutMs}
										onChange={(v) => {
											if (typeof v === "number") patchDraft({timeoutMs: v});
										}}
										addonAfter="ms"
										style={{width: 140}}
									/>
									<Button type="primary" icon={<SendOutlined />} loading={sending} onClick={() => void handleSend()}>
										Send
									</Button>
								</Flex>
								<Tabs
									size="small"
									items={[
										{
											key: "params",
											label: "Params",
											children: <KvEditor items={draft.query} onChange={(query) => patchDraft({query})} />
										},
										{
											key: "headers",
											label: "Headers",
											children: (
												<KvEditor items={draft.headers} onChange={(headers) => patchDraft({headers})} />
											)
										},
										{
											key: "body",
											label: "Body",
											children: (
												<>
													<Select
														value={draft.bodyMode}
														style={{width: 160, marginBottom: 8}}
														onChange={(v: HttpBodyMode) => patchDraft({bodyMode: v})}
														options={[
															{value: "none", label: "none"},
															{value: "json", label: "json"},
															{value: "raw", label: "raw"},
															{value: "urlencoded", label: "urlencoded"},
															{value: "multipart", label: "multipart"}
														]}
													/>
													{draft.bodyMode !== "none" && draft.bodyMode !== "multipart" ? (
														<TextArea
															rows={8}
															value={draft.bodyText}
															onChange={(e) => patchDraft({bodyText: e.target.value})}
														/>
													) : null}
													{draft.bodyMode === "multipart" ? (
														<Upload
															multiple
															beforeUpload={(file) => {
																setMultipartFiles((prev) => [...prev, {field: file.name, file}]);
																return false;
															}}
															onRemove={(file) => {
																setMultipartFiles((prev) => prev.filter((f) => f.file.name !== file.name));
															}}
														>
															<Button icon={<UploadOutlined />}>选择文件</Button>
														</Upload>
													) : null}
												</>
											)
										},
										{
											key: "auth",
											label: "Auth",
											children: (
												<Space direction="vertical" style={{width: "100%"}}>
													<Select
														value={draft.authMode}
														style={{width: 160}}
														onChange={(v: HttpAuthMode) => patchDraft({authMode: v})}
														options={[
															{value: "none", label: "none"},
															{value: "bearer", label: "bearer"},
															{value: "basic", label: "basic"}
														]}
													/>
													{draft.authMode === "bearer" ? (
														<Input
															placeholder="Token"
															value={draft.auth.token ?? ""}
															onChange={(e) => patchDraft({auth: {...draft.auth, token: e.target.value}})}
														/>
													) : null}
													{draft.authMode === "basic" ? (
														<>
															<Input
																placeholder="Username"
																value={draft.auth.username ?? ""}
																onChange={(e) =>
																	patchDraft({auth: {...draft.auth, username: e.target.value}})
																}
															/>
															<Password
																placeholder="Password"
																value={draft.auth.password ?? ""}
																onChange={(e) =>
																	patchDraft({auth: {...draft.auth, password: e.target.value}})
																}
															/>
														</>
													) : null}
												</Space>
											)
										},
										{
											key: "scripts",
											label: "脚本",
											children: (
												<>
													<Text type="secondary">Pre-request</Text>
													<TextArea
														rows={5}
														value={draft.preScript}
														onChange={(e) => patchDraft({preScript: e.target.value})}
														style={{marginBottom: 8}}
													/>
													<Text type="secondary">Tests</Text>
													<TextArea
														rows={5}
														value={draft.postScript}
														onChange={(e) => patchDraft({postScript: e.target.value})}
													/>
												</>
											)
										},
										{key: "docs", label: "文档", children: docsTab}
									]}
								/>
							</>
						) : (
							<Empty description="选择或新建一个请求" />
						)}
					</div>
					<div className="http-client-response">
						{response ? (
							<>
								<Flex justify="space-between" align="center">
									<Descriptions size="small" column={3} style={{flex: 1}}>
										<Descriptions.Item label="Status">{response.status}</Descriptions.Item>
										<Descriptions.Item label="Time">{response.durationMs} ms</Descriptions.Item>
										<Descriptions.Item label="Truncated">{response.truncated ? "yes" : "no"}</Descriptions.Item>
									</Descriptions>
									<Button size="small" onClick={() => void handleSaveExample()}>
										保存为示例
									</Button>
								</Flex>
								<Paragraph>
									<Text strong>Headers</Text>
								</Paragraph>
								<pre className="http-client-pre">{JSON.stringify(response.headers, null, 2)}</pre>
								<Paragraph copyable={{text: response.body}}>
									<Text strong>Body</Text>
								</Paragraph>
								<Paragraph className="http-client-pre">{response.body}</Paragraph>
								{response.tests.length > 0 ? (
									<ul>
										{response.tests.map((t, i) => (
											<li key={i}>
												{t.passed ? "✓" : "✗"} {t.name}
												{t.error ? ` — ${t.error}` : ""}
											</li>
										))}
									</ul>
								) : null}
								{response.logs.length > 0 ? (
									<>
										<Paragraph>
											<Text strong>Console</Text>
										</Paragraph>
										<pre className="http-client-pre">{response.logs.join("\n")}</pre>
									</>
								) : null}
							</>
						) : (
							<Empty description="响应" />
						)}
					</div>
				</div>
			</Flex>

			<Modal
				title={
					nameModal?.mode === "createCollection"
						? "新建集合"
						: nameModal?.mode === "renameCollection"
							? "重命名集合"
							: nameModal?.mode === "createFolder"
								? "新建文件夹"
								: nameModal?.mode === "createRequest"
									? "新建请求"
									: "重命名请求"
				}
				open={!!nameModal}
				onCancel={() => setNameModal(null)}
				onOk={() => void handleNameOk()}
				confirmLoading={nameSubmitting}
				destroyOnClose
			>
				<Form form={nameForm} layout="vertical">
					<Form.Item name="name" label="名称" rules={[{required: true, message: "请输入名称"}]}>
						<Input />
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title="导出"
				open={exportOpen}
				onCancel={() => setExportOpen(false)}
				onOk={() => void handleExport()}
				confirmLoading={exportSubmitting}
				destroyOnClose
				afterOpenChange={(open) => {
					if (open) {
						exportForm.setFieldsValue({
							collectionIds: selectedCollectionId ? [selectedCollectionId] : [],
							environmentIds: activeEnvId ? [activeEnvId] : []
						});
					}
				}}
			>
				<Form form={exportForm} layout="vertical" initialValues={{collectionIds: [], environmentIds: []}}>
					<Form.Item name="collectionIds" label="集合">
						<Select
							mode="multiple"
							options={collections.map((c) => ({value: c.id, label: c.name}))}
						/>
					</Form.Item>
					<Form.Item name="environmentIds" label="环境">
						<Select
							mode="multiple"
							options={environments.map((e) => ({value: e.id, label: e.name}))}
						/>
					</Form.Item>
					<Form.Item
						name="password"
						label="密钥"
						rules={[{required: true, min: 6, message: "至少 6 位"}]}
					>
						<Password />
					</Form.Item>
					<Form.Item
						name="confirmPassword"
						label="确认密钥"
						dependencies={["password"]}
						rules={[
							{required: true, message: "请确认密钥"},
							({getFieldValue}) => ({
								validator(_, value) {
									if (!value || getFieldValue("password") === value) return Promise.resolve();
									return Promise.reject(new Error("两次密码不一致"));
								}
							})
						]}
					>
						<Password />
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title="导入"
				open={importOpen}
				onCancel={() => {
					setImportOpen(false);
					setImportStep(1);
				}}
				onOk={() => void (importStep === 1 ? handlePreview() : handleCommit())}
				confirmLoading={importSubmitting}
				okText={importStep === 1 ? "预览" : "导入"}
				destroyOnClose
			>
				{importStep === 1 ? (
					<Form form={importForm} layout="vertical">
						<Upload
							fileList={importFileList}
							maxCount={1}
							beforeUpload={async (file) => {
								setImportFileList([{uid: file.uid, name: file.name, originFileObj: file}]);
								setImportBase64(await readFileAsBase64(file));
								return false;
							}}
							onRemove={() => {
								setImportFileList([]);
								setImportBase64("");
							}}
						>
							<Button icon={<UploadOutlined />}>选择 zip</Button>
						</Upload>
						<Form.Item
							name="password"
							label="密钥"
							style={{marginTop: 12}}
							rules={[{required: true, min: 6, message: "至少 6 位"}]}
						>
							<Password />
						</Form.Item>
					</Form>
				) : (
					<>
						<Input
							placeholder="改名后缀"
							value={importSuffix}
							onChange={(e) => setImportSuffix(e.target.value)}
							style={{marginBottom: 12}}
						/>
						<Table
							size="small"
							rowKey={(r) => previewKey(r.kind, r.name)}
							pagination={false}
							dataSource={previewRows}
							columns={[
								{title: "类型", dataIndex: "kind", width: 100},
								{title: "名称", dataIndex: "name"},
								{
									title: "冲突",
									dataIndex: "conflict",
									width: 70,
									render: (v: boolean) => (v ? "是" : "否")
								},
								{
									title: "操作",
									render: (_: unknown, row) => (
										<Radio.Group
											size="small"
											value={importActions[previewKey(row.kind, row.name)]}
											onChange={(e) =>
												setImportActions((prev) => ({
													...prev,
													[previewKey(row.kind, row.name)]: e.target.value
												}))
											}
											options={
												row.conflict
													? [
															{label: "跳过", value: "skip"},
															{label: "覆盖", value: "overwrite"},
															{label: "改名", value: "rename"}
														]
													: [{label: "创建", value: "create"}]
											}
										/>
									)
								}
							]}
						/>
					</>
				)}
			</Modal>

			<Modal
				title="环境变量"
				open={envModalOpen}
				onCancel={() => setEnvModalOpen(false)}
				onOk={() => void saveEnvVars()}
				okButtonProps={{disabled: !activeEnvId}}
			>
				<Space style={{marginBottom: 12}}>
					<Input
						placeholder="新环境名称"
						value={envName}
						onChange={(e) => setEnvName(e.target.value)}
					/>
					<Button onClick={() => void createEnv()}>创建环境</Button>
				</Space>
				{activeEnvId ? (
					<Flex gap={8} align="center" style={{marginBottom: 12}}>
						<Text>自动 Cookie</Text>
						<Switch
							size="small"
							checked={environments.find((e) => e.id === activeEnvId)?.cookieAuto ?? true}
							onChange={(v) => void handleCookieAuto(v)}
						/>
						<Button size="small" onClick={() => void handleClearCookies()}>
							清空 Cookie
						</Button>
					</Flex>
				) : null}
				{varRows.map((row, i) => (
					<Flex key={i} gap={8} style={{marginBottom: 8}}>
						<Input
							placeholder="key"
							value={row.key}
							onChange={(e) =>
								setVarRows((prev) => prev.map((r, idx) => (idx === i ? {...r, key: e.target.value} : r)))
							}
						/>
						<Input
							placeholder={row.isSecret && row.hasValue ? "已保存" : "value"}
							value={row.value}
							onChange={(e) =>
								setVarRows((prev) => prev.map((r, idx) => (idx === i ? {...r, value: e.target.value} : r)))
							}
						/>
						<Checkbox
							checked={row.isSecret}
							onChange={(e) =>
								setVarRows((prev) =>
									prev.map((r, idx) => (idx === i ? {...r, isSecret: e.target.checked} : r))
								)
							}
						>
							密钥
						</Checkbox>
						<Button
							type="text"
							icon={<DeleteOutlined />}
							onClick={() => setVarRows((prev) => prev.filter((_, idx) => idx !== i))}
						/>
					</Flex>
				))}
				<Button type="dashed" block onClick={() => setVarRows((prev) => [...prev, {key: "", value: "", isSecret: false}])}>
					添加变量
				</Button>
			</Modal>

			<Modal
				title="集合变量"
				open={colVarsOpen}
				onCancel={() => setColVarsOpen(false)}
				onOk={() => void saveColVars()}
			>
				{colVarRows.map((row, i) => (
					<Flex key={i} gap={8} style={{marginBottom: 8}}>
						<Input
							placeholder="key"
							value={row.key}
							onChange={(e) =>
								setColVarRows((prev) => prev.map((r, idx) => (idx === i ? {...r, key: e.target.value} : r)))
							}
						/>
						<Input
							placeholder={row.isSecret && row.hasValue ? "已保存" : "value"}
							value={row.value}
							onChange={(e) =>
								setColVarRows((prev) => prev.map((r, idx) => (idx === i ? {...r, value: e.target.value} : r)))
							}
						/>
						<Checkbox
							checked={row.isSecret}
							onChange={(e) =>
								setColVarRows((prev) =>
									prev.map((r, idx) => (idx === i ? {...r, isSecret: e.target.checked} : r))
								)
							}
						>
							密钥
						</Checkbox>
						<Button
							type="text"
							icon={<DeleteOutlined />}
							onClick={() => setColVarRows((prev) => prev.filter((_, idx) => idx !== i))}
						/>
					</Flex>
				))}
				<Button
					type="dashed"
					block
					onClick={() => setColVarRows((prev) => [...prev, {key: "", value: "", isSecret: false}])}
				>
					添加变量
				</Button>
			</Modal>
		</div>
	);
}
