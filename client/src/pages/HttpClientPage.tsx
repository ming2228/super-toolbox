import {guardDraft} from "../utils/draftGuard.ts";
import {randomId} from "../utils/randomId.ts";
import {Collaboration} from "../components/httpClient/Collaboration.tsx";
import {canAddHttpChild, sharedPatch} from "../components/httpClient/httpChanges.ts";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import {hasPendingHttpSave, scheduleHttpSave, trackHttpSave} from "../components/httpClient/workspaceSave.ts";
import {ActionButton} from "../components/PanelControls.tsx";
import {saveDownload} from "../utils/saveDownload.ts";
import {LoopExecutionModal} from "../components/httpClient/LoopExecutionModal.tsx";
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type Key} from "react";
import {createPortal} from "react-dom";
import {
	Button,
	ConfigProvider,
	Divider,
	Dropdown,
	Empty,
	Flex,
	Form,
	Input,
	InputNumber,
	Menu,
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


	LoadingOutlined,
	PlusOutlined,
	SendOutlined,
	SettingOutlined,

	UploadOutlined
} from "@ant-design/icons";
import {ImportReceipt, commitSource} from "../http/importReceipt.ts";
import httpClient, {
	HTTP_METHODS,
	type HttpAssertion,
	type HttpAuthMode,
	type HttpBodyMode,
	type HttpAccess,
	type HttpCollection,
	type HttpCookie,
	type HttpEnvironment,
	type HttpFolder,
	type HttpIoPlatform,
	type HttpKvItem,
	type HttpLoadtest,
	type HttpMethod,
	type HttpOp,
	type HttpRequest,
	type HttpRequestCase,
	type HttpRequestSummary,
	type HttpSendLog,
	type HttpSendResult,
	type HttpSendSnapshot,
	type HttpSwaggerOrphanRequest,
	type HttpZipAction,
	type HttpZipDecision,
	type HttpZipPreviewItem
} from "../http/httpClient.ts";
import {AssertionEditor, OpsEditor} from "../components/httpClient/OpsPanel.tsx";
import {JsonBodyEditor} from "../components/httpClient/JsonBodyEditor.tsx";
import {KvTable} from "../components/httpClient/KvTable.tsx";
import {FormItemsEditor} from "../components/httpClient/FormItemsEditor.tsx";
import {formItemsAfterBodyModeChange} from "../components/httpClient/formItems.ts";
import {VarHintInput} from "../components/httpClient/VarHintInput.tsx";
import {mergeVarNames} from "../components/httpClient/varHint.ts";
import {
	displayUrl,
	pathPlaceholderKeys,
	splitUrlQuery,
	syncPathItems
} from "../components/httpClient/requestUrlParams.ts";
import {InheritPreview} from "../components/httpClient/InheritPreview.tsx";
import {
	buildInheritPreviewGroups,
	inheritGroupHasContent,
	listAncestorLayers,
	mergeHeaderLayers,
	requestLayerGroup,
	skipFrom,
	skipKey,
	toggleSkipList,
	type InheritKind
} from "../components/httpClient/inheritSkip.ts";
import {generatedContentTypeHeader} from "../components/httpClient/impliedContentType.ts";
import {EnvVarMatrixEditor} from "../components/httpClient/EnvVarMatrixEditor.tsx";
import {
	ADD_ENVIRONMENT_VALUE,
	createEnvInitialRows,
	emptyValues,
	envValuePlaceholder,
	findDuplicateKeys,
	payloadFromRows,
	rowsFromMatrix,
	type EnvVarMatrixRow
} from "../components/httpClient/envVarMatrix.ts";
import {
	ALL_COLLECTIONS,
	HTTP_TREE_ITEM_HEIGHT,
	buildHttpClientTree,
	collectExpandableKeys,
	filterTreeByScope,
	filterTreeNodes,
	keysToRevealSelection,
	mergeExpandedKeys,
	type SearchNode
} from "../components/httpClient/treeSearch.ts";
import {HttpResponsePanel} from "../components/httpClient/HttpResponsePanel.tsx";
import {HttpClientWorkspace} from "../components/httpClient/HttpClientWorkspace.tsx";
import {RequestTabBar, type RequestTab} from "../components/httpClient/RequestTabBar.tsx";
import {
	getRequestTabCloseKeys, nextRequestTabAfterClose, openRequestTab, readRequestTabs, saveRequestTabs,
	type RequestTabCloseScope
} from "../components/httpClient/requestTabs.ts";
import {LoadtestPanel} from "../components/httpClient/LoadtestPanel.tsx";
import TruncatedTextPopover from "../components/TruncatedTextPopover.tsx";

const {DirectoryTree} = Tree;
const {Password} = Input;
const {Paragraph, Text, Title} = Typography;

type NodeKind = "collection" | "folder" | "request" | "case" | "history" | "historyItem" | "loadtest";

type EditorDraft = HttpRequest & {
	caseId?: string | null;
	historyScratch?: boolean;
	requestLayer?: {
		assertions: HttpAssertion[];
		id: string;
		name: string;
		preOps: HttpOp[];
		postOps: HttpOp[];
		headers: HttpKvItem[];
	};
};

type ScopeDraft = {
	shared?: boolean;
	kind: "collection" | "folder";
	id: string;
	collectionId: string;
	name: string;
	preOps: HttpOp[];
	postOps: HttpOp[];
	headers: HttpKvItem[];
	skipInheritPre: string[];
	skipInheritPost: string[];
	skipInheritHeaders: string[];
};

function localLayerLabel(kind: InheritKind) {
	if (kind === "pre") return "本层前置";
	if (kind === "post") return "本层后置";
	return "本层 Headers";
}

function LocalLayerHeading({
	kind,
	groups
}: {
	kind: InheritKind;
	groups: {ops?: HttpOp[]; headers?: HttpKvItem[]}[];
}) {
	if (!groups.some((g) => inheritGroupHasContent(g, kind))) return null;
	return (
		<Text strong style={{display: "block", margin: "12px 0 8px"}}>
			{localLayerLabel(kind)}
		</Text>
	);
}

function emptyKv(): HttpKvItem[] {
	return [{key: "", value: "", enabled: true}];
}

function mergeUrlIntoQuery(url: string, query: HttpKvItem[]): {url: string; query: HttpKvItem[]} {
	if (!url.includes("?")) return {url, query: query.length ? query : emptyKv()};
	const {pathUrl, query: fromUrl} = splitUrlQuery(url);
	const existing = query.filter((q) => q.key.trim());
	const seen = new Set(existing.map((q) => q.key));
	const merged = [...existing];
	for (const item of fromUrl) {
		if (!item.key.trim() || seen.has(item.key)) continue;
		merged.push(item);
		seen.add(item.key);
	}
	return {
		url: pathUrl,
		query: merged.length ? merged : emptyKv()
	};
}

function toDraft(req: HttpRequest, cse?: HttpRequestCase): EditorDraft {
	const basePath = cse ? (cse.path ?? []) : (req.path ?? []);
	const baseQuery = cse ? (cse.query ?? []) : (req.query ?? []);
	const baseFormItems = cse ? (cse.formItems ?? []) : (req.formItems ?? []);
	const {url, query} = mergeUrlIntoQuery(req.url, baseQuery);
	const path = syncPathItems(url, basePath);
	if (!cse) {
		return {
			...req,
			url,
			path,
			query,
			formItems: baseFormItems,
			preOps: req.preOps ?? [],
			postOps: req.postOps ?? [],
			assertions: req.assertions ?? [],
			skipInheritPre: req.skipInheritPre ?? [],
			skipInheritPost: req.skipInheritPost ?? [],
			skipInheritHeaders: req.skipInheritHeaders ?? [],
			caseId: null
		};
	}
	return {
		...req,
		name: cse.name,
		url,
		path,
		query,
		formItems: baseFormItems,
		headers: cse.headers,
		bodyMode: cse.bodyMode,
		bodyText: cse.bodyText,
		bodyExample: cse.bodyExample ?? "",
		authMode: cse.authMode,
		auth: cse.auth,
		timeoutMs: cse.timeoutMs,
		preOps: cse.preOps ?? [],
		postOps: cse.postOps ?? [],
		assertions: cse.assertions ?? [],
		preScript: cse.preScript,
		postScript: cse.postScript,
		skipInheritPre: req.skipInheritPre ?? [],
		skipInheritPost: req.skipInheritPost ?? [],
		skipInheritHeaders: req.skipInheritHeaders ?? [],
		caseId: cse.id,
		requestLayer: {
			assertions: req.assertions ?? [],
			id: req.id,
			name: req.name,
			preOps: req.preOps ?? [],
			postOps: req.postOps ?? [],
			headers: req.headers ?? []
		}
	};
}

function persistKey(d: EditorDraft): string {
	return JSON.stringify({
		id: d.id,
		caseId: d.caseId ?? null,
		name: d.name,
		method: d.method,
		url: d.url,
		path: d.path ?? [],
		query: d.query,
		headers: d.headers,
		formItems: d.formItems ?? [],
		bodyMode: d.bodyMode,
		bodyText: d.bodyText,
		bodyExample: d.bodyExample ?? "",
		authMode: d.authMode,
		auth: d.auth,
		timeoutMs: d.timeoutMs,
		preOps: d.preOps ?? [],
		postOps: d.postOps ?? [],
		assertions: d.assertions ?? [],
		description: d.description,
		skipInheritPre: d.skipInheritPre ?? [],
		skipInheritPost: d.skipInheritPost ?? [],
		skipInheritHeaders: d.skipInheritHeaders ?? []
	});
}

function nodeKey(kind: NodeKind, id: string) {
	return `${kind}:${id}`;
}

function parseKey(key: string): {kind: NodeKind; id: string} {
	const idx = key.indexOf(":");
	return {kind: key.slice(0, idx) as NodeKind, id: key.slice(idx + 1)};
}

function showError(res: {message?: string}, fallback: string) {
	message.error(res.message || fallback);
}

function headersRecordToKv(headers: Record<string, string>): HttpKvItem[] {
	const items = Object.entries(headers).map(([key, value]) => ({key, value, enabled: true}));
	return items.length > 0 ? items : emptyKv();
}

function kvToHeadersRecord(items: HttpKvItem[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const item of items) {
		if (item.enabled === false || !item.key.trim()) continue;
		out[item.key] = item.value;
	}
	return out;
}

function snapshotToDraft(snap: HttpSendSnapshot): EditorDraft {
	const {url, query} = mergeUrlIntoQuery(snap.url, emptyKv());
	const formItems =
		snap.bodyMode === "urlencoded" && snap.body
			? [...new URLSearchParams(snap.body).entries()].map(([key, value]) => ({
					id: randomId(),
					key,
					value,
					enabled: true,
					kind: "text" as const
				}))
			: [];
	return {
		id: "",
		collectionId: snap.collectionId,
		folderId: null,
		name: "历史快照",
		method: (HTTP_METHODS.includes(snap.method as HttpMethod) ? snap.method : "GET") as HttpMethod,
		url,
		path: syncPathItems(url, []),
		query,
		headers: headersRecordToKv(snap.headers),
		formItems,
		bodyMode: snap.bodyMode === "multipart" ? "none" : snap.bodyMode,
		bodyText: snap.body,
		authMode: snap.authMode ?? "none",
		auth: snap.auth ?? {},
		preScript: "",
		postScript: "",
		description: "",
		exampleStatus: null,
		exampleHeaders: null,
		exampleBody: null,
		bodyExample: "",
		timeoutMs: 30000,
		updateAt: 0,
		preOps: [],
		postOps: [],
		assertions: [],
		skipInheritPre: [],
		skipInheritPost: [],
		skipInheritHeaders: [],
		caseId: null,
		historyScratch: true
	};
}

function zipFilename(platform: HttpIoPlatform) {
	return `http-client-${platform}.zip`;
}

function downloadBase64Zip(base64: string, filename: string) {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	const blob = new Blob([bytes], {type: "application/zip"});
	return saveDownload(blob, filename);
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
	| {mode: "renameRequest"; id: string; name: string}
	| {mode: "createCase"; requestId: string}
	| {mode: "renameCase"; id: string; name: string}
	| {mode: "renameLoadtest"; id: string; name: string};

type NameFormValues = {name: string; collectionId?: string; parentId?: string};

const PARENT_ROOT = "__root__";

type ParentOption = {value: string; label: string; name: string; depth: number};

function buildParentFolderOptions(folders: HttpFolder[], collectionName: string): ParentOption[] {
	const build = (parentId: string | null, depth: number, parentPath: string): ParentOption[] => {
		const children = folders
			.filter((f) => f.parentId === parentId)
			.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
		return children.flatMap((f) => {
			const path = parentPath ? `${parentPath} / ${f.name}` : f.name;
			return [
				{value: f.id, label: path, name: f.name, depth},
				...build(f.id, depth + 1, path)
			];
		});
	};
	const rootLabel = `${collectionName}（根目录）`;
	return [{value: PARENT_ROOT, label: rootLabel, name: rootLabel, depth: 0}, ...build(null, 1, "")];
}

export default function HttpClientPage() {
	const [revision, setRevision] = useState(0);
	useDataImportSuccess("http", () => setRevision(previous => previous + 1));
	const refresh = useCallback(() => setRevision(previous => previous + 1), []);
	return <HttpClientSession key={revision} refresh={refresh} />;
}

function HttpClientSession({refresh}: {refresh: () => void}) {
	const [collab, setCollab] = useState<{resource?: string}>();
	const [newVersion, setNewVersion] = useState(false);
	useEffect(() => {
		let stamp: {stamp: string; latest: string} | undefined;
		let stopped = false;
		let timer: number;
		async function check() {
			const res = await httpClient.collab<{stamp: string; latest: string}>({action: "stamp"});
			if (stopped) return;
			if (res.code === 200 && res.result) {
				if (stamp && stamp.stamp !== res.result.stamp && !hasPendingHttpSave() && !hasUnsavedEditor()) {
					message.info("HTTP 集合权限或上下架状态有变化，已刷新工作区");
					refresh();
					return;
				}
				if (!stamp || (stamp.stamp === res.result.stamp && stamp.latest !== res.result.latest)) {
					if (stamp) setNewVersion(true);
					stamp = res.result;
				}
			}
			timer = window.setTimeout(check, 15000);
		}
		void check();
		return () => {stopped = true; window.clearTimeout(timer);};
	}, [refresh]);
	const [collections, setCollections] = useState<HttpCollection[]>([]);
	const [trees, setTrees] = useState<Record<string, CollectionTree>>({});
	const [environments, setEnvironments] = useState<HttpEnvironment[]>([]);
	const [activeEnvId, setActiveEnvId] = useState<string | null>(null);
	const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
	const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
	const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);
	const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
	const [loadtests, setLoadtests] = useState<HttpLoadtest[]>([]);
	const [selectedLoadtestId, setSelectedLoadtestId] = useState<string | null>(null);
	const [treeCtx, setTreeCtx] = useState<{
		x: number;
		y: number;
		kind: NodeKind;
		id: string;
		title: string;
	} | null>(null);
	const treeMenuRef = useRef<HTMLDivElement>(null);
	const [draft, setDraft] = useState<EditorDraft | null>(null);
	const editorNavigationRef = useRef(0);
	const pendingTabKeyRef = useRef<string | null>(null);
	const [initialTabs] = useState(readRequestTabs);
	const [requestTabKeys, setRequestTabKeys] = useState(initialTabs.keys);
	const [tabRestorePending, setTabRestorePending] = useState(initialTabs.activeKey !== null);
	const tabRestoreStarted = useRef(false);
	const [tabCatalogReady, setTabCatalogReady] = useState(false);
	const historyDraftsRef = useRef(new Map<string, EditorDraft>());
	const [scopeDraft, setScopeDraft] = useState<ScopeDraft | null>(null);
	const [envVarKeys, setEnvVarKeys] = useState<string[]>([]);
	const [collectionVarKeys, setCollectionVarKeys] = useState<string[]>([]);
	const [sending, setSending] = useState(false);
	const [loopOpen, setLoopOpen] = useState(false);
	const [loopRunning, setLoopRunning] = useState(false);
	useEffect(() => { setLoopOpen(false); setLoopRunning(false); }, [draft?.id, draft?.caseId]);
	const sendAbortRef = useRef<AbortController | null>(null);
	useEffect(() => () => sendAbortRef.current?.abort(), []);
	const [responseEntry, setResponseEntry] = useState<{key: string; value: HttpSendResult} | null>(null);
	const [responseTabsKey, setResponseTabsKey] = useState(0);
	const [filesByTab, setFilesByTab] = useState<Record<string, Record<string, File>>>({});
	const [nameModal, setNameModal] = useState<NameModal | null>(null);
	const [nameSubmitting, setNameSubmitting] = useState(false);
	const [nameForm] = Form.useForm<NameFormValues>();
	const modalCollectionId = Form.useWatch("collectionId", nameForm);

	const [exportOpen, setExportOpen] = useState(false);
	const [exportSubmitting, setExportSubmitting] = useState(false);
	const [exportForm] = Form.useForm<{
		collectionIds: string[];
		environmentIds: string[];
		password: string;
		confirmPassword: string;
		platform: HttpIoPlatform;
	}>();
	const exportPlatform = Form.useWatch("platform", exportForm);

	const [receipt] = useState(() => new ImportReceipt(httpClient.cancelImport));
	useEffect(() => receipt.cancel, [receipt]);
	const [importOpen, setImportOpen] = useState(false);
	const [importSubmitting, setImportSubmitting] = useState(false);
	const [importStep, setImportStep] = useState<1 | 2>(1);
	const [importBase64, setImportBase64] = useState("");
	const [importPassword, setImportPassword] = useState("");
	const [importUrl, setImportUrl] = useState("");
	const [importSwaggerUsername, setImportSwaggerUsername] = useState("");
	const [importSwaggerPassword, setImportSwaggerPassword] = useState("");
	const [importPlatformUsed, setImportPlatformUsed] = useState<HttpIoPlatform | "springboot">("native");
	const [importFileList, setImportFileList] = useState<UploadFile[]>([]);
	const [previewCollections, setPreviewCollections] = useState<HttpZipPreviewItem[]>([]);
	const [previewEnvironments, setPreviewEnvironments] = useState<HttpZipPreviewItem[]>([]);
	const [importActions, setImportActions] = useState<Record<string, HttpZipAction>>({});
	const [importSuffix, setImportSuffix] = useState("");
	const [importForm] = Form.useForm<{
		platform: HttpIoPlatform | "springboot";
		password?: string;
		url?: string;
		swaggerUsername?: string;
		swaggerPassword?: string;
	}>();
	const importPlatform = Form.useWatch("platform", importForm) ?? "native";

	const [envModalOpen, setEnvModalOpen] = useState(false);
	const [createEnvOpen, setCreateEnvOpen] = useState(false);
	const [envName, setEnvName] = useState("");
	const [matrixRows, setMatrixRows] = useState<EnvVarMatrixRow[]>([]);
	const [matrixExpanded, setMatrixExpanded] = useState<string[]>([]);
	const [createVarRows, setCreateVarRows] = useState<
		{key: string; value: string; locked: boolean; defaultValue: string}[]
	>([]);
	const matrixUidRef = useRef(0);
	const [mockPortDraft, setMockPortDraft] = useState<number | null>(null);
	const [colVarsOpen, setColVarsOpen] = useState(false);
	const [settingsCollectionId, setSettingsCollectionId] = useState<string | null>(null);
	const [colVarRows, setColVarRows] = useState<{key: string; value: string}[]>([]);
	const [originalColKeys, setOriginalColKeys] = useState<string[]>([]);
	const [swaggerUrlDraft, setSwaggerUrlDraft] = useState("");
	const [swaggerUserDraft, setSwaggerUserDraft] = useState("");
	const [swaggerPassDraft, setSwaggerPassDraft] = useState("");
	const [swaggerPruneOpen, setSwaggerPruneOpen] = useState(false);
	const [swaggerPruneRows, setSwaggerPruneRows] = useState<HttpSwaggerOrphanRequest[]>([]);
	const [swaggerPruneLoading, setSwaggerPruneLoading] = useState(false);
	const [swaggerPruneSubmitting, setSwaggerPruneSubmitting] = useState(false);
	const [sendLogs, setSendLogs] = useState<HttpSendLog[]>([]);
	const [selectedHistoryId, setSelectedHistoryId] = useState<string | null>(null);
	const selectedTreeKey = selectedLoadtestId
		? nodeKey("loadtest", selectedLoadtestId)
		: selectedHistoryId
			? nodeKey("historyItem", selectedHistoryId)
			: selectedCaseId
				? nodeKey("case", selectedCaseId)
				: selectedRequestId
					? nodeKey("request", selectedRequestId)
					: selectedFolderId
						? nodeKey("folder", selectedFolderId)
						: selectedCollectionId
							? nodeKey("collection", selectedCollectionId)
							: null;
	const responseKey = draft ? selectedTreeKey : null;
	const responseKeyRef = useRef(responseKey);
	responseKeyRef.current = responseKey;
	const response = responseEntry?.key === responseKey ? responseEntry.value : null;
	const multipartFiles = (responseKey && filesByTab[responseKey]) || {};
	const tabCatalog = useMemo(() => {
		const result = new Map<string, RequestTab>();
		for (const collection of collections) {
			for (const request of trees[collection.id]?.requests ?? []) {
				const key = nodeKey("request", request.id);
				const title = `${collection.name} / ${request.name}`;
				result.set(key, {key, name: request.name, title, method: request.method});
				for (const item of request.cases ?? []) {
					const caseKey = nodeKey("case", item.id);
					result.set(caseKey, {
						key: caseKey,
						name: `${item.name} · ${request.name}`,
						title: `${title} / ${item.name}`,
						method: request.method
					});
				}
			}
		}
		for (const log of sendLogs) {
			if (!log.snapshot) continue;
			const key = nodeKey("historyItem", log.id);
			result.set(key, {key, name: `历史 · ${log.url}`, title: log.url, method: log.method});
		}
		return result;
	}, [collections, trees, sendLogs]);
	const requestTabs = useMemo(
		() => requestTabKeys.flatMap((key) => tabCatalog.get(key) ?? []),
		[requestTabKeys, tabCatalog]
	);
	const activeRequestTabKey = requestTabs.some((tab) => tab.key === responseKey) ? responseKey : null;
	const [expandedKeys, setExpandedKeys] = useState<Key[]>([]);
	const expandedKeysRef = useRef<Key[]>([]);
	expandedKeysRef.current = expandedKeys;
	const preSearchExpandedRef = useRef<Key[] | null>(null);
	const treeBodyRef = useRef<HTMLDivElement>(null);
	const httpTreeRef = useRef<ComponentRef<typeof DirectoryTree>>(null);
	const pendingScrollToSelectedRef = useRef(false);
	const [treeViewportHeight, setTreeViewportHeight] = useState(0);
	const [searchCollectionId, setSearchCollectionId] = useState(ALL_COLLECTIONS);
	const [searchInput, setSearchInput] = useState("");
	const [searchQuery, setSearchQuery] = useState("");
	const [cookieModalOpen, setCookieModalOpen] = useState(false);
	const [cookieAuto, setCookieAuto] = useState(true);
	const [cookieRows, setCookieRows] = useState<HttpCookie[]>([]);
	const cookieRowsRef = useRef<HttpCookie[]>([]);
	cookieRowsRef.current = cookieRows;
	const [cookieAdd, setCookieAdd] = useState({name: "", value: "", domain: "", path: "/"});

	const settingsCollection = collections.find((c) => c.id === settingsCollectionId) ?? null;

	const refreshLogs = useCallback(async () => {
		const res = await httpClient.listLogs();
		if (res.code !== 200 || !res.result) return false;
		setSendLogs(res.result);
		return true;
	}, []);

	const loadAll = useCallback(async () => {
		setTabCatalogReady(false);
		const [colRes, envRes, ltRes] = await Promise.all([
			httpClient.listCollections(),
			httpClient.listEnvironments(),
			httpClient.listLoadtests()
		]);
		if (colRes.code !== 200 || !colRes.result) {
			showError(colRes, "加载集合失败");
			return;
		}
		if (envRes.code !== 200 || !envRes.result) {
			showError(envRes, "加载环境失败");
			return;
		}
		if (ltRes.code === 200 && ltRes.result) {
			setLoadtests(ltRes.result);
		} else {
			showError(ltRes, "加载压测失败");
		}
		setCollections(colRes.result);
		setEnvironments(envRes.result.environments);
		const activeId = envRes.result.activeId;
		if (!activeId && envRes.result.environments.length === 1) {
			const onlyId = envRes.result.environments[0]!.id;
			setActiveEnvId(onlyId);
			void httpClient.setActiveEnvironment(onlyId);
		} else {
			setActiveEnvId(activeId);
		}
		const nextTrees: Record<string, CollectionTree> = {};
		await Promise.all(
			colRes.result.map(async (col) => {
				const treeRes = await httpClient.getTree(col.id);
				if (treeRes.code === 200 && treeRes.result) nextTrees[col.id] = treeRes.result;
			})
		);
		setTrees(nextTrees);
		const logsLoaded = await refreshLogs();
		setTabCatalogReady(logsLoaded && Object.keys(nextTrees).length === colRes.result.length);
	}, [refreshLogs]);

	useEffect(() => {
		void loadAll();
	}, [loadAll]);

	const historyRequestId = draft?.historyScratch ? null : draft?.id;
	const historyCaseId = draft?.caseId ?? null;
	useEffect(() => {
		if (!historyRequestId || !responseKey) return;
		const controller = new AbortController();
		void (async () => {
			const res = await httpClient.getLatestResponse(historyRequestId, historyCaseId, controller.signal);
			if (controller.signal.aborted || responseKeyRef.current !== responseKey) return;
			if (res.code !== 200) {
				showError(res, "加载历史响应失败");
				return;
			}
			const latest = res.result;
			if (latest) setResponseEntry((current) => current?.key === responseKey ? current : {key: responseKey, value: latest});
		})();
		return () => controller.abort();
	}, [historyRequestId, historyCaseId, responseKey]);

	const activeCollectionId = draft?.collectionId ?? scopeDraft?.collectionId ?? selectedCollectionId ?? null;
	const sharedCollection = collections.some(c => c.id === activeCollectionId && c.shared);
	const hintCollectionId = sharedCollection ? null : activeCollectionId;
	const varNames = useMemo(() => mergeVarNames(envVarKeys, collectionVarKeys), [envVarKeys, collectionVarKeys]);

	const refreshEnvVarKeys = useCallback(async () => {
		const res = await httpClient.listEnvVarMatrix();
		if (res.code === 200 && res.result) {
			setEnvVarKeys(res.result.keys);
		} else {
			showError(res, "加载变量失败");
		}
	}, []);

	const refreshCollectionVarKeys = useCallback(async (collectionId: string | null) => {
		if (!collectionId) {
			setCollectionVarKeys([]);
			return;
		}
		const res = await httpClient.listCollectionVars(collectionId);
		if (res.code === 200 && res.result) {
			setCollectionVarKeys(res.result.map((v) => v.key));
		} else {
			showError(res, "加载集合变量失败");
		}
	}, []);

	useEffect(() => {
		void refreshEnvVarKeys();
	}, [refreshEnvVarKeys]);

	useEffect(() => {
		if (!hintCollectionId) {
			setCollectionVarKeys([]);
			return;
		}
		let cancelled = false;
		void (async () => {
			const res = await httpClient.listCollectionVars(hintCollectionId);
			if (cancelled) return;
			if (res.code === 200 && res.result) {
				setCollectionVarKeys(res.result.map((v) => v.key));
			} else {
				showError(res, "加载集合变量失败");
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [hintCollectionId]);

	useEffect(() => {
		setMockPortDraft(null);
	}, [selectedCollectionId]);

	useEffect(() => {
		const timer = window.setTimeout(() => setSearchQuery(searchInput), 500);
		return () => window.clearTimeout(timer);
	}, [searchInput]);

	useEffect(() => {
		if (searchCollectionId === ALL_COLLECTIONS) return;
		if (!collections.some((c) => c.id === searchCollectionId)) {
			setSearchCollectionId(ALL_COLLECTIONS);
		}
	}, [collections, searchCollectionId]);

	useEffect(() => {
		if (!treeCtx) return;
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target as Node | null;
			if (treeMenuRef.current?.contains(target)) return;
			if (target instanceof Element && target.closest(".ant-popover")) return;
			setTreeCtx(null);
		};
		const timer = window.setTimeout(() => {
			document.addEventListener("pointerdown", onPointerDown, true);
		}, 0);
		return () => {
			window.clearTimeout(timer);
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [treeCtx]);

	useLayoutEffect(() => {
		const menu = treeMenuRef.current;
		if (!treeCtx || !menu) return;
		const positionMenu = () => {
			const {width, height} = menu.getBoundingClientRect();
			const {innerHeight, innerWidth} = window;
			const {x, y} = treeCtx;
			menu.style.left = `${Math.max(0, Math.min(x, innerWidth - width))}px`;
			menu.style.top = `${y + height <= innerHeight ? y : Math.max(0, y - height)}px`;
		};
		positionMenu();
		const observer = new ResizeObserver(positionMenu);
		observer.observe(menu);
		window.addEventListener("resize", positionMenu);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", positionMenu);
		};
	}, [treeCtx]);

	const applyingRemote = useRef(false);
	const saveTimer = useRef<(() => void) | null>(null);
	const pendingDraftSave = useRef(Promise.resolve());
	const lastSavedRef = useRef("");
	const draftRef = useRef<EditorDraft | null>(null);
	draftRef.current = draft;

	const saveDraft = useCallback(async (d: EditorDraft) => {
		if (d.historyScratch) return;
		const key = persistKey(d);
		if (key === lastSavedRef.current) return;
		const patch = {
			name: d.name,
			path: d.path ?? [],
			query: d.query,
			headers: d.headers,
			formItems: d.formItems ?? [],
			bodyMode: d.bodyMode,
			bodyText: d.bodyText,
			bodyExample: d.bodyExample ?? "",
			authMode: d.authMode,
			auth: d.auth,
			timeoutMs: d.timeoutMs,
			preOps: d.preOps ?? [],
			postOps: d.postOps ?? [],
			assertions: d.assertions ?? [],
			description: d.description,
			...(d.caseId
				? {}
				: {
						method: d.method,
						url: d.url,
						skipInheritPre: d.skipInheritPre ?? [],
						skipInheritPost: d.skipInheritPost ?? [],
						skipInheritHeaders: d.skipInheritHeaders ?? []
					})
		};
		const changes = d.shared ? sharedPatch(patch, lastSavedRef.current) : patch;
		const res = d.caseId
			? await httpClient.updateCase(d.caseId, changes)
			: await httpClient.updateRequest(d.id, changes);
		if (res.code !== 200) {
			showError(res, "保存失败");
			return;
		}
		if (draftRef.current?.id === d.id && draftRef.current?.caseId === d.caseId) {
			lastSavedRef.current = key;
		}
		setTrees((prev) => {
			const tree = prev[d.collectionId];
			if (!tree) return prev;
			return {
				...prev,
				[d.collectionId]: {
					...tree,
					requests: tree.requests.map((r) => {
						if (r.id !== d.id) return r;
						if (d.caseId) {
							return {
								...r,
								cases: (r.cases ?? []).map((c) => (c.id === d.caseId ? {...c, name: d.name} : c))
							};
						}
						return {...r, url: d.url, method: d.method, name: d.name};
					})
				}
			};
		});
	}, []);

	const persistDraft = useCallback((d: EditorDraft) => {
		pendingDraftSave.current = pendingDraftSave.current
			.then(() => saveDraft(d))
			.catch(() => {
				message.error("保存失败");
			});
		return trackHttpSave(pendingDraftSave.current);
	}, [saveDraft]);

	const scopeTimer = useRef<(() => void) | null>(null);
	const lastScopeKey = useRef("");
	const scopeRef = useRef<ScopeDraft | null>(null);
	scopeRef.current = scopeDraft;
	const applyingScope = useRef(false);
	function hasUnsavedEditor() {
		const request = draftRef.current;
		const scope = scopeRef.current;
		return Boolean((request && !request.historyScratch && persistKey(request) !== lastSavedRef.current)
			|| (scope && JSON.stringify(scope) !== lastScopeKey.current));
	}
	useEffect(() => guardDraft(() => hasPendingHttpSave() || hasUnsavedEditor()), []);

	const saveScope = useCallback(async (d: ScopeDraft) => {
		const key = JSON.stringify(d);
		if (key === lastScopeKey.current) return;
		const patch = {preOps: d.preOps, postOps: d.postOps, headers: d.headers};
		if (d.kind === "collection") {
			const res = await httpClient.patchCollection(d.id, d.shared ? sharedPatch(patch, lastScopeKey.current) : patch);
			if (res.code !== 200 || !res.result) {
				showError(res, "保存失败");
				return;
			}
			lastScopeKey.current = key;
			setCollections((prev) => prev.map((c) => (c.id === d.id ? res.result! : c)));
			return;
		}
		const folder = {
			...patch,
			skipInheritPre: d.skipInheritPre ?? [],
			skipInheritPost: d.skipInheritPost ?? [],
			skipInheritHeaders: d.skipInheritHeaders ?? []
		};
		const res = await httpClient.patchFolder(d.id, d.shared ? sharedPatch(folder, lastScopeKey.current) : folder);
		if (res.code !== 200 || !res.result) {
			showError(res, "保存失败");
			return;
		}
		lastScopeKey.current = key;
		setTrees((prev) => {
			const tree = prev[d.collectionId];
			if (!tree) return prev;
			return {
				...prev,
				[d.collectionId]: {
					...tree,
					folders: tree.folders.map((f) => (f.id === d.id ? res.result! : f))
				}
			};
		});
	}, []);

	const scopeQueue = useRef(Promise.resolve());
	const persistScope = useCallback((d: ScopeDraft) => {
		scopeQueue.current = scopeQueue.current.then(() => saveScope(d)).catch(() => {
			message.error("保存失败");
		});
		return trackHttpSave(scopeQueue.current);
	}, [saveScope]);

	const flushScope = useCallback(async () => {
		if (scopeTimer.current) {
			scopeTimer.current();
			scopeTimer.current = null;
		}
		const d = scopeRef.current;
		if (!d) return;
		await persistScope(d);
	}, [persistScope]);

	const flushDraft = useCallback(async () => {
		if (saveTimer.current) {
			saveTimer.current();
			saveTimer.current = null;
		}
		const d = draftRef.current;
		if (!d) return;
		if (d.historyScratch && responseKeyRef.current) {
			historyDraftsRef.current.set(responseKeyRef.current, d);
			return;
		}
		await persistDraft(d);
	}, [persistDraft]);

	useEffect(() => {
		if (applyingRemote.current) {
			applyingRemote.current = false;
			return;
		}
		if (!draft) return;
		if (persistKey(draft) === lastSavedRef.current) return;
		saveTimer.current = scheduleHttpSave(() => {
			void persistDraft(draft);
		}, 400);
		return () => {
			if (saveTimer.current) saveTimer.current();
		};
	}, [draft, persistDraft]);

	useEffect(() => {
		if (applyingScope.current) {
			applyingScope.current = false;
			return;
		}
		if (!scopeDraft) return;
		if (JSON.stringify(scopeDraft) === lastScopeKey.current) return;
		scopeTimer.current = scheduleHttpSave(() => {
			void persistScope(scopeDraft);
		}, 400);
		return () => {
			if (scopeTimer.current) scopeTimer.current();
		};
	}, [scopeDraft, persistScope]);

	const activateSavedDraft = (next: EditorDraft) => {
		applyingRemote.current = true;
		lastSavedRef.current = persistKey(next);
		setSelectedRequestId(next.id);
		setSelectedCaseId(next.caseId ?? null);
		setSelectedHistoryId(null);
		setSelectedLoadtestId(null);
		setDraft(next);
		setScopeDraft(null);
		setSelectedCollectionId(next.collectionId);
		setSelectedFolderId(next.folderId);
		const key = next.caseId ? nodeKey("case", next.caseId) : nodeKey("request", next.id);
		setRequestTabKeys((keys) => openRequestTab(keys, key));
		setTabRestorePending(false);
		setResponseEntry((current) => current?.key === key ? current : null);
	};

	const openRequest = async (id: string, navigation = ++editorNavigationRef.current) => {
		if (navigation !== editorNavigationRef.current) return false;
		const res = await httpClient.getRequest(id);
		if (navigation !== editorNavigationRef.current) return false;
		if (res.code !== 200 || !res.result) {
			showError(res, "加载请求失败");
			return false;
		}
		if (!(await flushBeforeTabSwitch(navigation))) return false;
		activateSavedDraft(toDraft(res.result));
		return true;
	};

	const openCase = async (id: string, navigation = ++editorNavigationRef.current) => {
		if (navigation !== editorNavigationRef.current) return false;
		const cseRes = await httpClient.getCase(id);
		if (navigation !== editorNavigationRef.current) return false;
		if (cseRes.code !== 200 || !cseRes.result) {
			showError(cseRes, "加载用例失败");
			return false;
		}
		const reqRes = await httpClient.getRequest(cseRes.result.requestId);
		if (navigation !== editorNavigationRef.current) return false;
		if (reqRes.code !== 200 || !reqRes.result) {
			showError(reqRes, "加载请求失败");
			return false;
		}
		if (!(await flushBeforeTabSwitch(navigation))) return false;
		activateSavedDraft(toDraft(reqRes.result, cseRes.result));
		return true;
	};

	const openHistoryItem = (log: HttpSendLog) => {
		if (!log.snapshot) {
			message.warning("旧记录没有快照，无法回放");
			return false;
		}
		const key = nodeKey("historyItem", log.id);
		const next = historyDraftsRef.current.get(key) ?? snapshotToDraft(log.snapshot);
		applyingRemote.current = true;
		lastSavedRef.current = persistKey(next);
		setSelectedHistoryId(log.id);
		setSelectedRequestId(null);
		setSelectedCaseId(null);
		setSelectedFolderId(null);
		setSelectedCollectionId(log.snapshot.collectionId);
		setSelectedLoadtestId(null);
		setDraft(next);
		setScopeDraft(null);
		setRequestTabKeys((keys) => openRequestTab(keys, key));
		setTabRestorePending(false);
		setResponseEntry((current) => current?.key === key ? current : null);
		return true;
	};

	const patchDraft = (patch: Partial<EditorDraft>) => {
		setDraft((prev) => (prev ? {...prev, ...patch} : prev));
	};

	const cancelEditorSend = useCallback(() => {
		const controller = sendAbortRef.current;
		sendAbortRef.current = null;
		controller?.abort();
		setSending(false);
	}, []);

	const flushBeforeTabSwitch = async (navigation: number) => {
		await flushScope();
		if (scopeRef.current && JSON.stringify(scopeRef.current) !== lastScopeKey.current) return false;
		while (navigation === editorNavigationRef.current) {
			const outgoing = draftRef.current;
			await flushDraft();
			if (draftRef.current !== outgoing) continue;
			if (navigation !== editorNavigationRef.current) return false;
			return !outgoing || Boolean(outgoing.historyScratch) || persistKey(outgoing) === lastSavedRef.current;
		}
		return false;
	};

	const clearRequestEditor = useCallback(() => {
		setDraft(null);
		setSelectedRequestId(null);
		setSelectedCaseId(null);
		setSelectedHistoryId(null);
		setSelectedCollectionId(null);
		setSelectedFolderId(null);
		cancelEditorSend();
		setResponseEntry(null);
	}, [cancelEditorSend]);

	const selectRequestTab = async (key: string | null) => {
		const navigation = ++editorNavigationRef.current;
		pendingTabKeyRef.current = key;
		try {
			return await loadRequestTab(key, navigation);
		} finally {
			if (navigation === editorNavigationRef.current) pendingTabKeyRef.current = null;
		}
	};

	const loadRequestTab = async (key: string | null, navigation: number) => {
		if (key && key === responseKeyRef.current) return true;
		if (!(await flushBeforeTabSwitch(navigation))) return false;
		if (!key) {
			clearRequestEditor();
			return true;
		}
		const {kind, id} = parseKey(key);
		if (kind === "case") return openCase(id, navigation);
		if (kind === "request") return openRequest(id, navigation);
		const log = sendLogs.find((item) => item.id === id);
		return log ? openHistoryItem(log) : false;
	};

	const closeEditorTabs = async (key: string, scope: RequestTabCloseScope) => {
		const closed = new Set(getRequestTabCloseKeys(requestTabKeys, key, scope));
		if (closed.size === 0) return false;
		const current = responseKeyRef.current;
		if (current && closed.has(current)) {
			const next = nextRequestTabAfterClose(requestTabs.map((tab) => tab.key), closed, current);
			if (!(await selectRequestTab(next))) return false;
		} else if (pendingTabKeyRef.current && closed.has(pendingTabKeyRef.current)) {
			// An in-progress load must not reopen a tab the user just closed.
			editorNavigationRef.current += 1;
			pendingTabKeyRef.current = null;
		}
		setRequestTabKeys((keys) => keys.filter((item) => !closed.has(item)));
		for (const item of closed) historyDraftsRef.current.delete(item);
		setFilesByTab((previous) => Object.fromEntries(Object.entries(previous).filter(([item]) => !closed.has(item))));
		return true;
	};

	const pickMultipartFile = (id: string, file: File | null) => {
		if (!responseKey) return;
		setFilesByTab((previous) => {
			const files = {...previous[responseKey]};
			if (file) files[id] = file;
			else delete files[id];
			return {...previous, [responseKey]: files};
		});
	};

	useEffect(() => {
		if (!tabCatalogReady || !tabRestorePending || tabRestoreStarted.current) return;
		tabRestoreStarted.current = true;
		const savedKey = initialTabs.activeKey;
		const key = savedKey && tabCatalog.has(savedKey) ? savedKey : requestTabs[0]?.key;
		if (editorNavigationRef.current === 0 && key) {
			void selectRequestTab(key).finally(() => setTabRestorePending(false));
		} else {
			setTabRestorePending(false);
		}
	}, [tabCatalogReady, tabRestorePending, initialTabs.activeKey, tabCatalog, requestTabs, selectRequestTab]);

	useEffect(() => {
		if (tabRestorePending) return;
		saveRequestTabs({keys: requestTabKeys, activeKey: responseKey && requestTabKeys.includes(responseKey) ? responseKey : null});
	}, [tabRestorePending, requestTabKeys, responseKey]);

	useEffect(() => {
		if (!tabCatalogReady) return;
		const staleKeys = new Set(requestTabKeys.filter((key) => !tabCatalog.has(key)));
		if (staleKeys.size === 0) return;
		setRequestTabKeys((keys) => keys.filter((key) => !staleKeys.has(key)));
		for (const key of staleKeys) historyDraftsRef.current.delete(key);
		setFilesByTab((files) => Object.fromEntries(Object.entries(files).filter(([key]) => !staleKeys.has(key))));
		if (responseKey && staleKeys.has(responseKey)) {
			editorNavigationRef.current += 1;
			clearRequestEditor();
		}
	}, [tabCatalogReady, tabCatalog, requestTabKeys, responseKey, clearRequestEditor]);

	const handleSelect = async (_keys: Key[], info: {node: DataNode}) => {
		const {kind, id} = parseKey(String(info.node.key));
		if (kind === "history") return;
		if (kind === "historyItem" || kind === "case" || kind === "request") {
			void selectRequestTab(String(info.node.key));
			return;
		}
		if (scopeRef.current?.kind === kind && scopeRef.current.id === id) return;
		if (!await flushBeforeTabSwitch(++editorNavigationRef.current)) return;
		setTabRestorePending(false);
		if (kind === "loadtest") {
			setDraft(null);
			setScopeDraft(null);
			setSelectedRequestId(null);
			setSelectedCaseId(null);
			setSelectedHistoryId(null);
			setSelectedCollectionId(null);
			setSelectedFolderId(null);
			cancelEditorSend();
			setResponseEntry(null);
			setSelectedLoadtestId(id === "root" ? "root" : id);
			return;
		}
		if (kind === "collection") {
			const col = collections.find((c) => c.id === id);
			applyingScope.current = true;
			const next: ScopeDraft = {
				kind: "collection",
				shared: col?.shared,
				id,
				collectionId: id,
				name: col?.name ?? "",
				preOps: col?.preOps ?? [],
				postOps: col?.postOps ?? [],
				headers: col?.headers ?? [],
				skipInheritPre: [],
				skipInheritPost: [],
				skipInheritHeaders: []
			};
			lastScopeKey.current = JSON.stringify(next);
			setScopeDraft(next);
			setDraft(null);
			setSelectedCollectionId(id);
			setSelectedFolderId(null);
			setSelectedRequestId(null);
			setSelectedCaseId(null);
			setSelectedHistoryId(null);
			setSelectedLoadtestId(null);
			cancelEditorSend();
			setResponseEntry(null);
		} else if (kind === "folder") {
			const folder = Object.values(trees)
				.flatMap((t) => t.folders)
				.find((f) => f.id === id);
			if (folder) {
				applyingScope.current = true;
				const next: ScopeDraft = {
					kind: "folder",
					shared: folder.shared,
					id: folder.id,
					collectionId: folder.collectionId,
					name: folder.name,
					preOps: folder.preOps ?? [],
					postOps: folder.postOps ?? [],
					headers: folder.headers ?? [],
					skipInheritPre: folder.skipInheritPre ?? [],
					skipInheritPost: folder.skipInheritPost ?? [],
					skipInheritHeaders: folder.skipInheritHeaders ?? []
				};
				lastScopeKey.current = JSON.stringify(next);
				setScopeDraft(next);
				setDraft(null);
				setSelectedCollectionId(folder.collectionId);
				setSelectedFolderId(folder.id);
				setSelectedRequestId(null);
				setSelectedCaseId(null);
				setSelectedHistoryId(null);
				setSelectedLoadtestId(null);
				cancelEditorSend();
				setResponseEntry(null);
			}
		}
	};

	const contextParentId = useMemo(() => {
		if (!selectedCollectionId || !selectedFolderId) return null;
		const folders = trees[selectedCollectionId]?.folders ?? [];
		return folders.some((f) => f.id === selectedFolderId) ? selectedFolderId : null;
	}, [selectedCollectionId, selectedFolderId, trees]);

	const access = useMemo(() => {
		const index = new Map<string, HttpAccess>();
		for (const c of collections) {
			index.set(c.id, c);
			for (const folder of trees[c.id]?.folders ?? []) index.set(folder.id, folder);
			for (const req of trees[c.id]?.requests ?? []) {
				index.set(req.id, req);
				for (const item of req.cases ?? []) index.set(item.id, item);
			}
		}
		return index;
	}, [collections, trees]);
	const owned = useMemo(() => collections.filter(c => !c.shared), [collections]);
	const ownedTrees = useMemo(() => Object.fromEntries(owned.filter(c => trees[c.id]).map(c => [c.id, trees[c.id]])), [owned, trees]);
	const canCreate = canAddHttpChild(access.get(contextParentId ?? selectedCollectionId ?? collections[0]?.id));
	const parentFolderOptions = useMemo(() => {
		const col = collections.find((c) => c.id === modalCollectionId);
		if (!col) return [{value: PARENT_ROOT, label: "集合根目录", name: "集合根目录", depth: 0}];
		return buildParentFolderOptions(trees[col.id]?.folders ?? [], col.name)
			.map(option => ({...option, disabled: !canAddHttpChild(option.value === PARENT_ROOT ? col : access.get(option.value))}));
	}, [collections, modalCollectionId, trees, access]);

	const openCreateFolderModal = (collectionId: string, parentId: string | null) => {
		setTreeCtx(null);
		setNameModal({mode: "createFolder", collectionId, parentId});
		nameForm.setFieldsValue({
			name: "",
			collectionId,
			parentId: parentId ?? PARENT_ROOT
		});
	};

	const openCreateRequestModal = (collectionId: string, folderId: string | null) => {
		setTreeCtx(null);
		setNameModal({mode: "createRequest", collectionId, folderId});
		nameForm.setFieldsValue({
			name: "",
			collectionId,
			parentId: folderId ?? PARENT_ROOT
		});
	};

	const handleNameOk = async () => {
		if (!nameModal) return;
		const {name, collectionId, parentId} = await nameForm.validateFields();
		const parent = parentId === PARENT_ROOT || parentId == null ? null : parentId;
		if ((nameModal.mode === "createRequest" || nameModal.mode === "createFolder") &&
			!canAddHttpChild(access.get(parent ?? collectionId ?? nameModal.collectionId))) {
			message.warning("请先选择有编辑权限的目录");
			return;
		}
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
						collectionId: collectionId ?? nameModal.collectionId,
						parentId: parent,
						name
					});
					break;
				case "createRequest":
					res = await httpClient.createRequest({
						collectionId: collectionId ?? nameModal.collectionId,
						folderId: parent,
						name,
						method: "GET",
						url: ""
					});
					break;
				case "renameRequest":
					res = await httpClient.updateRequest(nameModal.id, {name});
					break;
				case "createCase":
					res = await httpClient.createCase(nameModal.requestId, {name});
					break;
				case "renameCase":
					res = await httpClient.updateCase(nameModal.id, {name});
					break;
				case "renameLoadtest":
					res = await httpClient.patchLoadtest(nameModal.id, {name});
					break;
			}
			if (res.code === 200) {
				message.success("已保存");
				setNameModal(null);
				await loadAll();
				if (nameModal.mode === "createRequest" && res.result && "collectionId" in res.result && "method" in res.result) {
					const created = res.result;
					const treeRes = await httpClient.getTree(created.collectionId);
					const defaultCase = treeRes.result?.requests.find((r) => r.id === created.id)?.cases?.[0];
					if (defaultCase) await openCase(defaultCase.id);
					else await openRequest(created.id);
				}
				if (nameModal.mode === "createCase" && res.result && "requestId" in res.result) {
					await openCase(res.result.id);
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
					: kind === "case"
						? await httpClient.deleteCase(id)
						: kind === "loadtest"
							? await httpClient.deleteLoadtest(id)
							: await httpClient.deleteRequest(id);
		if (res.code === 200) {
			message.success(kind === "loadtest" || access.get(id)?.personal ? "已删除" : "已移入回收站");
			if (scopeDraft && (scopeDraft.id === id || scopeDraft.collectionId === id)) setScopeDraft(null);
			setTreeCtx(null);
			if (kind === "request" && id === selectedRequestId) {
				setSelectedRequestId(null);
				setSelectedCaseId(null);
				setDraft(null);
			}
			if (kind === "case" && id === selectedCaseId) {
				setSelectedCaseId(null);
				setDraft(null);
			}
			if (kind === "collection" && id === selectedCollectionId) {
				setSelectedCollectionId(null);
				setSelectedFolderId(null);
			}
			if (kind === "folder" && id === selectedFolderId) setSelectedFolderId(null);
			if (kind === "loadtest" && id === selectedLoadtestId) setSelectedLoadtestId("root");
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

	const handleRefreshSwagger = async (collectionId: string) => {
		setTreeCtx(null);
		const hide = message.loading("正在更新文档…", 0);
		try {
			const res = await httpClient.refreshSwagger(collectionId);
			hide();
			if (res.code !== 200) {
				showError(res, "更新文档失败");
				return;
			}
			message.success("文档已更新");
			await loadAll();
			if (selectedCollectionId !== collectionId) return;
			if (selectedCaseId) {
				await openCase(selectedCaseId);
				return;
			}
			if (selectedRequestId) await openRequest(selectedRequestId);
		} catch {
			hide();
			message.error("更新文档失败");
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
			path: draft.path ?? [],
			query: draft.query,
			headers: draft.headers,
			formItems: draft.formItems ?? [],
			bodyMode: draft.bodyMode,
			bodyText: draft.bodyText,
			bodyExample: draft.bodyExample ?? "",
			authMode: draft.authMode,
			auth: draft.auth,
			preOps: draft.preOps ?? [],
			postOps: draft.postOps ?? [],
			assertions: draft.assertions ?? [],
			description: draft.description,
			timeoutMs: draft.timeoutMs,
			caseId: draft.caseId ?? null
		};
	};

	const handleSend = async () => {
		if (!draft || !responseKey || loopRunning || sendAbortRef.current) return;
		const ac = new AbortController();
		sendAbortRef.current = ac;
		setSending(true);
		try {
			if (draft.historyScratch) {
				const snapshot: HttpSendSnapshot = {
					collectionId: draft.collectionId,
					method: draft.method,
					url: displayUrl(draft.url, draft.query),
					headers: kvToHeadersRecord(draft.headers),
					body: draft.bodyText,
					bodyMode: draft.bodyMode === "multipart" ? "none" : draft.bodyMode,
					authMode: draft.authMode,
					auth: draft.auth
				};
				const res = await httpClient.sendSnapshot(
					{snapshot, environmentId: activeEnvId},
					ac.signal
				);
				if (ac.signal.aborted) {
					message.info("已终止请求");
					return;
				}
				if (res.code === 200 && res.result) {
					if (responseKeyRef.current === responseKey) {
						setResponseEntry({key: responseKey, value: res.result});
						setResponseTabsKey((k) => k + 1);
					}
					await refreshLogs();
				} else {
					showError(res, "发送失败");
				}
				return;
			}
			const payload = sendDraftPayload();
			if (!payload) return;
			const emptyPathKey = pathPlaceholderKeys(draft.url).find((key) => {
				const row = (draft.path ?? []).find((p) => p.key === key);
				return !row?.value.trim();
			});
			if (emptyPathKey && !draft.shared) {
				message.error(`路径参数 ${emptyPathKey} 未填写`);
				return;
			}
			// Persist skip lists (and other draft/scope fields) before send; /send does not write skips.
			await flushDraft();
			await flushScope();
			const formItems = draft.formItems ?? [];
			const files =
				draft.bodyMode === "multipart"
					? formItems
							.filter((item) => item.kind === "file" && item.enabled !== false)
							.flatMap((item) => {
								const file = multipartFiles[item.id];
								return file ? [{id: item.id, file}] : [];
							})
					: undefined;
			if (draft.bodyMode === "multipart") {
				const missing = formItems.find(
					(item) =>
						item.kind === "file" &&
						item.enabled !== false &&
						item.key.trim() &&
						!multipartFiles[item.id]
				);
				if (missing) {
					message.error(`form-data 字段 ${missing.key} 未选择文件`);
					return;
				}
			}
			// Shared sends resolve the saved values on the server, including hidden fields.
			if (draft.shared && (draftRef.current !== draft || hasUnsavedEditor())) {
				message.error("共享请求尚未保存，请检查后再发送");
				return;
			}
			const res = await httpClient.send(draft.shared
				? {id: payload.id, caseId: payload.caseId, environmentId: payload.environmentId}
				: payload, files, ac.signal);
			if (ac.signal.aborted) {
				message.info("已终止请求");
				return;
			}
			if (res.code === 200 && res.result) {
				if (responseKeyRef.current === responseKey) {
					setResponseEntry({key: responseKey, value: res.result});
					setResponseTabsKey((k) => k + 1);
					lastSavedRef.current = persistKey(draft);
				}
				await refreshLogs();
			} else {
				showError(res, "发送失败");
			}
		} finally {
			if (sendAbortRef.current === ac) {
				sendAbortRef.current = null;
				setSending(false);
			}
		}
	};

	const handleAbortSend = () => {
		sendAbortRef.current?.abort();
	};

	const handleSaveExample = async () => {
		if (!draft || !response) return;
		const res = await httpClient.updateRequest(draft.id, {
			exampleStatus: response.status,
			exampleHeaders: response.headers,
			exampleBody: response.body
		});
		if (res.code === 200 && res.result) {
			const {exampleStatus, exampleHeaders, exampleBody} = res.result;
			if (responseKeyRef.current === responseKey) {
				setDraft((current) => current ? {...current, exampleStatus, exampleHeaders, exampleBody} : current);
			}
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
				const res = await httpClient.exportZip({
					...values,
					environmentIds: values.platform === "openapi" ? [] : values.environmentIds
				});
				if (res.code === 200 && res.result?.base64) {
					const status = await downloadBase64Zip(res.result.base64, zipFilename(values.platform));
					if (status === "failed") return;
					if (status === "browser") message.success("已导出");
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

	const resetImportExceptPlatform = () => {
		setImportBase64("");
		setImportFileList([]);
		setImportPassword("");
		setImportUrl("");
		setImportSwaggerUsername("");
		setImportSwaggerPassword("");
		importForm.setFieldsValue({
			password: undefined,
			url: undefined,
			swaggerUsername: undefined,
			swaggerPassword: undefined
		});
	};

	const resetImportStep = () => {
		receipt.cancel();
		setImportStep(1);
		resetImportExceptPlatform();
	};

	const handlePreview = async () => {
		try {
			const values = await importForm.validateFields();
			const platform = values.platform ?? "native";
			if (platform !== "springboot" && !importBase64) {
				message.error(platform === "native" ? "请选择 zip 文件" : "请选择文件");
				return;
			}
			setImportSubmitting(true);
			const accept = receipt.begin();
			try {
				const res =
					platform === "springboot"
						? await httpClient.previewImportFromUrl({
							url: values.url ?? "",
							username: values.swaggerUsername,
							password: values.swaggerPassword
						})
						: await httpClient.previewImport({
								base64: importBase64,
								password: values.password,
								platform
							});
				if (!accept(res.result?.importReceipt)) return;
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
					setImportPassword(values.password ?? "");
					setImportUrl(values.url ?? "");
					setImportSwaggerUsername(values.swaggerUsername ?? "");
					setImportSwaggerPassword(values.swaggerPassword ?? "");
					setImportPlatformUsed(platform);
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
			const res =
				importPlatformUsed === "springboot"
					? await httpClient.commitImportFromUrl({
							url: importUrl,
							username: importSwaggerUsername,
							password: importSwaggerPassword,
							decisions
						})
					: await httpClient.commitImport({
							...commitSource(receipt.consume(), {base64: importBase64}),
							password: importPassword,
							platform: importPlatformUsed,
							decisions
						});
			if (res.code === 200) {
				message.success("导入成功");
				setImportOpen(false);
				resetImportStep();
				await loadAll();
			} else {
				if (res.code === 410) setImportStep(1);
				showError(res, "导入失败");
			}
		} finally {
			setImportSubmitting(false);
		}
	};

	const openEnvModal = async () => {
		const res = await httpClient.listEnvVarMatrix();
		if (res.code === 200 && res.result) {
			matrixUidRef.current = res.result.keys.length;
			setMatrixRows(
				rowsFromMatrix(res.result.keys, res.result.environments, res.result.defaults ?? {})
			);
			setMatrixExpanded([]);
			setEnvModalOpen(true);
		} else {
			showError(res, "加载变量失败");
		}
	};

	const openCreateEnvModal = async () => {
		const res = await httpClient.listEnvVarMatrix();
		if (res.code !== 200 || !res.result) {
			showError(res, "加载变量失败");
			return;
		}
		const matrix = res.result;
		setEnvName("");
		setCreateVarRows(
			createEnvInitialRows(matrix.keys).map((r) => ({
				...r,
				locked: true,
				defaultValue: matrix.defaults?.[r.key] ?? ""
			}))
		);
		setCreateEnvOpen(true);
	};

	const saveEnvVars = async () => {
		const dup = findDuplicateKeys(matrixRows);
		if (dup) {
			message.error(`变量名重复：${dup}`);
			return;
		}
		const res = await httpClient.putEnvVarMatrix(payloadFromRows(matrixRows));
		if (res.code === 200) {
			message.success("变量已保存");
			setEnvModalOpen(false);
			setEnvVarKeys([...new Set(matrixRows.map((r) => r.key.trim()).filter(Boolean))]);
			void refreshEnvVarKeys();
		} else {
			showError(res, "保存变量失败");
		}
	};

	const openCollectionSettings = async (collectionId: string) => {
		const col = collections.find((c) => c.id === collectionId);
		setSettingsCollectionId(collectionId);
		setMockPortDraft(col?.mockPort ?? null);
		setSwaggerUrlDraft(col?.swaggerSourceUrl ?? "");
		setSwaggerUserDraft(col?.swaggerBasicUsername ?? "");
		setSwaggerPassDraft(col?.swaggerBasicPassword ?? "");
		setSwaggerPruneOpen(false);
		setSwaggerPruneRows([]);
		const res = await httpClient.listCollectionVars(collectionId);
		if (res.code === 200 && res.result) {
			setColVarRows(
				res.result.map((v) => ({
					key: v.key,
					value: v.value ?? ""
				}))
			);
			setOriginalColKeys(res.result.map((v) => v.key));
			setColVarsOpen(true);
		} else {
			showError(res, "加载集合变量失败");
		}
	};

	const closeCollectionSettings = () => {
		setColVarsOpen(false);
		setSettingsCollectionId(null);
		setMockPortDraft(null);
		setSwaggerUrlDraft("");
		setSwaggerUserDraft("");
		setSwaggerPassDraft("");
		setSwaggerPruneOpen(false);
		setSwaggerPruneRows([]);
	};

	const saveSwaggerSourceUrl = async (): Promise<boolean> => {
		if (!settingsCollectionId) return true;
		const col = collections.find((c) => c.id === settingsCollectionId);
		if (!col?.swaggerSourceUrl) return true;
		const nextUrl = swaggerUrlDraft.trim();
		const nextUser = swaggerUserDraft.trim();
		const nextPass = swaggerPassDraft;
		const currentUrl = col.swaggerSourceUrl.trim();
		const currentUser = (col.swaggerBasicUsername ?? "").trim();
		const currentPass = col.swaggerBasicPassword ?? "";
		if (
			nextUrl.replace(/\/$/, "") === currentUrl.replace(/\/$/, "") &&
			nextUser === currentUser &&
			nextPass === currentPass
		) {
			return true;
		}
		const res = await httpClient.patchCollection(settingsCollectionId, {
			swaggerSourceUrl: nextUrl,
			swaggerBasicUsername: nextUser,
			swaggerBasicPassword: nextPass
		});
		if (res.code === 200 && res.result) {
			setCollections((prev) => prev.map((c) => (c.id === res.result!.id ? res.result! : c)));
			setSwaggerUrlDraft(res.result.swaggerSourceUrl ?? nextUrl);
			setSwaggerUserDraft(res.result.swaggerBasicUsername ?? nextUser);
			setSwaggerPassDraft(res.result.swaggerBasicPassword ?? nextPass);
			return true;
		}
		showError(res, "保存文档地址失败");
		return false;
	};

	const saveColVars = async () => {
		if (!settingsCollectionId) return;
		if (!(await saveSwaggerSourceUrl())) return;
		const kept = new Set(colVarRows.filter((r) => r.key.trim()).map((r) => r.key.trim()));
		for (const key of originalColKeys) {
			if (!kept.has(key)) {
				const del = await httpClient.deleteCollectionVar(settingsCollectionId, key);
				if (del.code !== 200) {
					showError(del, "删除变量失败");
					return;
				}
			}
		}
		const res = await httpClient.putCollectionVars(
			settingsCollectionId,
			colVarRows.filter((r) => r.key.trim())
		);
		if (res.code === 200) {
			message.success("集合设置已保存");
			const savedId = settingsCollectionId;
			closeCollectionSettings();
			if (savedId === hintCollectionId) {
				setCollectionVarKeys(colVarRows.filter((r) => r.key.trim()).map((r) => r.key.trim()));
			}
			void refreshCollectionVarKeys(hintCollectionId);
		} else {
			showError(res, "保存集合变量失败");
		}
	};

	const openSwaggerPrunePreview = async () => {
		if (!settingsCollectionId) return;
		if (!(await saveSwaggerSourceUrl())) return;
		setSwaggerPruneLoading(true);
		try {
			const res = await httpClient.previewSwaggerPrune(settingsCollectionId);
			if (res.code !== 200 || !res.result) {
				showError(res, "预览失败");
				return;
			}
			if (res.result.length === 0) {
				message.info("没有文档中不存在的接口");
				return;
			}
			setSwaggerPruneRows(res.result);
			setSwaggerPruneOpen(true);
		} finally {
			setSwaggerPruneLoading(false);
		}
	};

	const confirmSwaggerPrune = async () => {
		if (!settingsCollectionId) return;
		setSwaggerPruneSubmitting(true);
		try {
			const res = await httpClient.pruneSwagger(settingsCollectionId);
			if (res.code !== 200 || !res.result) {
				showError(res, "清除失败");
				return;
			}
			if (selectedCollectionId === settingsCollectionId) {
				setSelectedRequestId(null);
				setSelectedCaseId(null);
				setSelectedFolderId(null);
				setDraft(null);
			}
			message.success(`已清除 ${res.result.deleted} 个接口`);
			setSwaggerPruneOpen(false);
			setSwaggerPruneRows([]);
			await loadAll();
		} finally {
			setSwaggerPruneSubmitting(false);
		}
	};

	const handleCookieAuto = async (next: boolean) => {
		if (!activeEnvId) return;
		const res = await httpClient.patchCookies(activeEnvId, {cookieAuto: next});
		if (res.code === 200 && res.result) {
			setCookieAuto(res.result.cookieAuto);
			setEnvironments((prev) =>
				prev.map((e) => (e.id === activeEnvId ? {...e, cookieAuto: res.result!.cookieAuto} : e))
			);
		} else {
			showError(res, "更新 Cookie 设置失败");
		}
	};

	const loadCookies = useCallback(async () => {
		if (!activeEnvId) return;
		const res = await httpClient.getCookies(activeEnvId);
		if (res.code === 200 && res.result) {
			setCookieAuto(res.result.cookieAuto);
			setCookieRows(res.result.cookies);
			setEnvironments((prev) =>
				prev.map((e) => (e.id === activeEnvId ? {...e, cookieAuto: res.result!.cookieAuto} : e))
			);
		} else {
			showError(res, "加载 Cookie 失败");
		}
	}, [activeEnvId]);

	const openCookieModal = async () => {
		if (!activeEnvId) return;
		setCookieAdd({name: "", value: "", domain: "", path: "/"});
		setCookieModalOpen(true);
		await loadCookies();
	};

	const handleClearCookies = async () => {
		if (!activeEnvId) return;
		const res = await httpClient.patchCookies(activeEnvId, {clear: true});
		if (res.code === 200) {
			message.success("已清空 Cookie");
			await loadCookies();
		} else {
			showError(res, "清空 Cookie 失败");
		}
	};

	const handleAddCookie = async () => {
		if (!activeEnvId) return;
		const res = await httpClient.createCookie(activeEnvId, {
			name: cookieAdd.name,
			value: cookieAdd.value,
			domain: cookieAdd.domain,
			path: cookieAdd.path || "/"
		});
		if (res.code === 200 && res.result) {
			setCookieAdd({name: "", value: "", domain: "", path: "/"});
			setCookieRows((prev) => [...prev, res.result!]);
		} else {
			showError(res, "添加 Cookie 失败");
		}
	};

	const handleUpdateCookie = async (row: HttpCookie) => {
		if (!activeEnvId) return;
		const res = await httpClient.updateCookie(activeEnvId, row.id, {
			name: row.name,
			value: row.value,
			domain: row.domain,
			path: row.path || "/"
		});
		if (res.code === 200 && res.result) {
			setCookieRows((prev) => prev.map((c) => (c.id === row.id ? res.result! : c)));
		} else {
			showError(res, "更新 Cookie 失败");
			await loadCookies();
		}
	};

	const handleDeleteCookie = async (cookieId: string) => {
		if (!activeEnvId) return;
		const res = await httpClient.deleteCookie(activeEnvId, cookieId);
		if (res.code === 200) {
			setCookieRows((prev) => prev.filter((c) => c.id !== cookieId));
		} else {
			showError(res, "删除 Cookie 失败");
		}
	};

	const patchCookieRow = (id: string, patch: Partial<HttpCookie>) => {
		setCookieRows((prev) => {
			const next = prev.map((c) => (c.id === id ? {...c, ...patch} : c));
			cookieRowsRef.current = next;
			return next;
		});
	};

	const saveCookieRow = (id: string) => {
		const row = cookieRowsRef.current.find((c) => c.id === id);
		if (row) void handleUpdateCookie(row);
	};

	const createEnv = async () => {
		if (!envName.trim()) return;
		const dup = findDuplicateKeys(createVarRows);
		if (dup) {
			message.error(`变量名重复：${dup}`);
			return;
		}
		const res = await httpClient.createEnvironment(
			envName.trim(),
			createVarRows.filter((r) => r.key.trim()).map((r) => ({key: r.key.trim(), value: r.value}))
		);
		if (res.code === 200 && res.result) {
			setEnvName("");
			setCreateEnvOpen(false);
			await handleEnvChange(res.result.id);
			await loadAll();
			void refreshEnvVarKeys();
			message.success("已创建环境");
		} else {
			showError(res, "创建环境失败");
		}
	};

	const handleCreateLoadtest = async () => {
		await flushDraft();
		await flushScope();
		const res = await httpClient.createLoadtest();
		if (res.code !== 200 || !res.result) {
			showError(res, "创建压测失败");
			return;
		}
		await loadAll();
		editorNavigationRef.current += 1;
		setDraft(null);
		setScopeDraft(null);
		setSelectedRequestId(null);
		setSelectedCaseId(null);
		setSelectedHistoryId(null);
		setSelectedCollectionId(null);
		setSelectedFolderId(null);
		cancelEditorSend();
		setResponseEntry(null);
		setSelectedLoadtestId(res.result.id);
		setExpandedKeys((prev) => mergeExpandedKeys(prev, [nodeKey("loadtest", "root")]));
	};

	const treeData = useMemo<SearchNode[]>(
		() =>
			buildHttpClientTree({
				loadtests,
				collections,
				trees,
				history: sendLogs
			}),
		[loadtests, collections, trees, sendLogs]
	);

	const visibleTree = useMemo(
		() => filterTreeNodes(filterTreeByScope(treeData, searchCollectionId), searchQuery),
		[treeData, searchCollectionId, searchQuery]
	);

	useLayoutEffect(() => {
		const el = treeBodyRef.current;
		if (!el) return;
		const update = () => setTreeViewportHeight(el.clientHeight);
		update();
		const ro = new ResizeObserver(update);
		ro.observe(el);
		return () => ro.disconnect();
	}, [visibleTree.length]);

	useEffect(() => {
		const q = searchQuery.trim();
		if (q) {
			if (preSearchExpandedRef.current == null) {
				preSearchExpandedRef.current = expandedKeysRef.current;
			}
			setExpandedKeys(collectExpandableKeys(visibleTree));
			return;
		}
		if (preSearchExpandedRef.current == null) return;
		const restored = preSearchExpandedRef.current;
		preSearchExpandedRef.current = null;
		const hasSelection = Boolean(
			selectedFolderId ||
				selectedRequestId ||
				selectedCaseId ||
				selectedHistoryId ||
				selectedCollectionId ||
				selectedLoadtestId
		);
		if (!hasSelection) {
			setExpandedKeys(restored);
			return;
		}
		pendingScrollToSelectedRef.current = true;
		setExpandedKeys(
			mergeExpandedKeys(
				restored,
				keysToRevealSelection({
					collectionId: selectedCollectionId,
					folderId: selectedFolderId,
					requestId: selectedRequestId,
					caseId: selectedCaseId,
					historyId: selectedHistoryId,
					loadtestId: selectedLoadtestId,
					folders: selectedCollectionId ? (trees[selectedCollectionId]?.folders ?? []) : []
				})
			)
		);
	}, [
		searchQuery,
		searchCollectionId,
		visibleTree,
		selectedCollectionId,
		selectedFolderId,
		selectedRequestId,
		selectedCaseId,
		selectedHistoryId,
		selectedLoadtestId,
		trees
	]);

	useEffect(() => {
		if (!pendingScrollToSelectedRef.current || !selectedTreeKey) return;
		let cancelled = false;
		const frame = window.requestAnimationFrame(() => {
			if (cancelled) return;
			pendingScrollToSelectedRef.current = false;
			httpTreeRef.current?.scrollTo?.({key: selectedTreeKey, align: "auto"});
		});
		return () => {
			cancelled = true;
			window.cancelAnimationFrame(frame);
		};
	}, [
		expandedKeys,
		visibleTree,
		selectedTreeKey
	]);

	const allRequests = useMemo(
		() => Object.values(trees).flatMap((t) => t.requests),
		[trees]
	);

	const pasteRequests =
		(draft?.collectionId && trees[draft.collectionId]?.requests) ||
		(scopeDraft && trees[scopeDraft.collectionId]?.requests) ||
		[];

	const scopeAncestors = useMemo(() => {
		if (!scopeDraft || scopeDraft.kind !== "folder") return [];
		const col = collections.find((c) => c.id === scopeDraft.collectionId);
		const folders = trees[scopeDraft.collectionId]?.folders ?? [];
		const folder = folders.find((f) => f.id === scopeDraft.id);
		return listAncestorLayers(col, folders, folder?.parentId ?? null);
	}, [scopeDraft, collections, trees]);

	const requestAncestors = useMemo(() => {
		if (!draft) return [];
		const col = collections.find((c) => c.id === draft.collectionId);
		const folders = trees[draft.collectionId]?.folders ?? [];
		return listAncestorLayers(col, folders, draft.folderId);
	}, [draft, collections, trees]);

	const inheritedMergedHeaders = useMemo(() => {
		if (!draft) return [];
		const groups = buildInheritPreviewGroups(requestAncestors, "headers", skipFrom(draft));
		const layers = groups.filter((g) => g.inherited).map((g) => g.headers ?? []);
		if (draft.caseId && draft.requestLayer) layers.push(draft.requestLayer.headers);
		return mergeHeaderLayers(layers);
	}, [draft, requestAncestors]);

	const previewGroupsFor = (kind: InheritKind) => {
		if (scopeDraft?.kind === "folder") {
			return buildInheritPreviewGroups(scopeAncestors, kind, skipFrom(scopeDraft));
		}
		if (!draft) return [];
		const groups = buildInheritPreviewGroups(requestAncestors, kind, skipFrom(draft));
		if (draft.caseId && draft.requestLayer) {
			return [...groups, requestLayerGroup(draft.requestLayer, kind)];
		}
		return groups;
	};

	const onToggleInherit = (kind: InheritKind, ancestorId: string, inherited: boolean) => {
		const key = skipKey(kind);
		if (scopeDraft?.kind === "folder") {
			setScopeDraft({
				...scopeDraft,
				[key]: toggleSkipList(scopeDraft[key], ancestorId, inherited)
			});
			return;
		}
		if (!draft || draft.caseId) return;
		patchDraft({[key]: toggleSkipList(draft[key] ?? [], ancestorId, inherited)});
	};

	const collectionMenu = (col: HttpCollection): MenuProps["items"] => [
		{
			key: "folder",
			label: "新建文件夹",
			onClick: () => openCreateFolderModal(col.id, null)
		},
		{
			key: "request",
			label: "新建请求",
			onClick: () => openCreateRequestModal(col.id, null)
		},
		{
			key: "rename",
			label: "重命名",
			onClick: () => {
				setTreeCtx(null);
				setNameModal({mode: "renameCollection", id: col.id, name: col.name});
				nameForm.setFieldsValue({name: col.name});
			}
		},
		{
			key: "mock",
			label: col.mockEnabled ? "关闭 Mock" : "开启 Mock",
			onClick: () => void handleMock(col.id, !col.mockEnabled)
		},
		...(col.swaggerSourceUrl
			? [
					{
						key: "refreshSwagger",
						label: (
							<Popconfirm
								title="将按文档更新已有接口并添加新接口，文档中没有的本地接口会保留。继续？"
								okText="更新"
								onConfirm={() => void handleRefreshSwagger(col.id)}
							>
								<span onClick={(e) => e.stopPropagation()}>更新文档</span>
							</Popconfirm>
						)
					}
				]
			: []),
		{type: "divider" as const},
		{
			key: "delete",
			label: (
				<Popconfirm title="将集合及下级内容移入回收站？已共享内容将立即下架。" okButtonProps={{danger: true}} onConfirm={() => void handleDelete("collection", col.id)}>
					<span className="tree-ctx-menu-delete" onClick={(e) => e.stopPropagation()}>删除</span>
				</Popconfirm>
			)
		}
	];

	const allContextItems = (kind: NodeKind, id: string, title: string): MenuProps["items"] => {
		if (kind === "history" || kind === "historyItem") return [];
		if (kind === "loadtest") {
			if (id === "root") return [];
			return [
				{
					key: "rename",
					label: "重命名",
					onClick: () => {
						setTreeCtx(null);
						setNameModal({mode: "renameLoadtest", id, name: title});
						nameForm.setFieldsValue({name: title});
					}
				},
				{
					key: "delete",
					label: (
						<Popconfirm title="删除该压测？" okButtonProps={{danger: true}} onConfirm={() => void handleDelete("loadtest", id)}>
							<span className="tree-ctx-menu-delete" onClick={(e) => e.stopPropagation()}>删除</span>
						</Popconfirm>
					)
				}
			];
		}
		if (kind === "collection") {
			const col = collections.find((c) => c.id === id);
			return col ? collectionMenu(col) : [];
		}
		if (kind === "folder") {
			return [
				{
					key: "folder",
					label: "新建子文件夹",
					onClick: () => {
						const folder = Object.values(trees)
							.flatMap((t) => t.folders)
							.find((f) => f.id === id);
						if (!folder) return;
						openCreateFolderModal(folder.collectionId, folder.id);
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
						openCreateRequestModal(folder.collectionId, folder.id);
					}
				},
				{
					key: "delete",
					label: (
						<Popconfirm title={access.get(id)?.personal ? "删除个人新增的文件夹？" : "将文件夹及下级内容移入回收站？已共享内容将立即下架。同集合内相同地址的请求将暂停执行，不区分方法和查询参数。"} okButtonProps={{danger: true}} onConfirm={() => void handleDelete("folder", id)}>
							<span className="tree-ctx-menu-delete" onClick={(e) => e.stopPropagation()}>删除</span>
						</Popconfirm>
					)
				}
			];
		}
		if (kind === "case") {
			return [
				{
					key: "rename",
					label: "重命名",
					onClick: () => {
						setTreeCtx(null);
						setNameModal({mode: "renameCase", id, name: title});
						nameForm.setFieldsValue({name: title});
					}
				},
				{
					key: "delete",
					label: (
						<Popconfirm title={access.get(id)?.personal ? "删除个人新增的用例？" : "将用例移入回收站？已共享用例将立即下架。"} okButtonProps={{danger: true}} onConfirm={() => void handleDelete("case", id)}>
							<span className="tree-ctx-menu-delete" onClick={(e) => e.stopPropagation()}>删除</span>
						</Popconfirm>
					)
				}
			];
		}
		return [
			{
				key: "case",
				label: "新建用例",
				onClick: () => {
					setTreeCtx(null);
					setNameModal({mode: "createCase", requestId: id});
					nameForm.setFieldsValue({name: ""});
				}
			},
			{
				key: "rename",
				label: "重命名",
				onClick: () => {
					setTreeCtx(null);
					setNameModal({mode: "renameRequest", id, name: title});
					nameForm.setFieldsValue({
						name: draft?.id === id && !draft.caseId ? draft.name : title.replace(/^[A-Z]+\s/, "")
					});
				}
			},
			{
				key: "delete",
				label: (
					<Popconfirm title={access.get(id)?.personal ? "删除个人新增的请求？" : "将请求及下级内容移入回收站？已共享内容将立即下架。同集合内相同地址的请求将暂停执行，不区分方法和查询参数。"} okButtonProps={{danger: true}} onConfirm={() => void handleDelete("request", id)}>
						<span className="tree-ctx-menu-delete" onClick={(e) => e.stopPropagation()}>删除</span>
					</Popconfirm>
				)
			}
		];
	};

	const treeContextItems = (kind: NodeKind, id: string, title: string) => {
		const node = access.get(id);
		return allContextItems(kind, id, title)?.filter(item => {
			if (!node?.shared || kind === "loadtest") return true;
			if (!item || item.type === "divider" || node.pathOnly) return false;
			switch (item.key) {
				case "folder":
				case "request": return canAddHttpChild(node);
				case "case":
				case "rename": return true;
				case "delete": return node.personal;
				default: return false;
			}
		});
	};

	async function openCollaboration(resource?: string) {
		if (!await flushBeforeTabSwitch(++editorNavigationRef.current)) return;
		if (hasUnsavedEditor()) return;
		setCollab({resource});
		setNewVersion(false);
	}

	const editorId = draft?.caseId ?? draft?.id ?? scopeDraft?.id;
	const fieldSettings = editorId && !draft?.historyScratch && !access.get(editorId)?.personal && (
		<Button type="link" size="small" onClick={() => void openCollaboration(editorId)}>
			{sharedCollection ? "共享值与个人覆盖" : "字段可见性"}
		</Button>
	);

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
			{collab && <Collaboration initialId={activeCollectionId} initialResource={collab.resource} close={() => setCollab(undefined)} refresh={refresh} />}
			<Flex className="http-client-page-body" gap={12}>
				<div className="http-client-tree">
					<div className="http-client-tree-header">
						<Flex className="http-client-environment-bar" align="center" gap={4}>
							<Select
								allowClear
								placeholder="环境"
								size="small"
								aria-label="环境"
								value={activeEnvId}
								onChange={(v) => {
									if (v === ADD_ENVIRONMENT_VALUE) {
										void openCreateEnvModal();
										return;
									}
									void handleEnvChange(v ?? null);
								}}
								optionFilterProp="label"
								filterOption={(input, option) => {
									if (option?.value === ADD_ENVIRONMENT_VALUE) return true;
									return String(option?.label ?? "")
										.toLowerCase()
										.includes(input.toLowerCase());
								}}
								optionRender={(option) =>
									option.value === ADD_ENVIRONMENT_VALUE ? (
										<span className="http-client-env-add-option">
											<PlusOutlined /> 添加环境
										</span>
									) : (
										option.label
									)
								}
								options={[
									...environments.map((e) => ({value: e.id, label: e.shared ? "共享 · " + e.name : e.name})),
									{value: ADD_ENVIRONMENT_VALUE, label: "添加环境"}
								]}
							/>
							<Button size="small" onClick={() => void openEnvModal()}>
								环境变量
							</Button>
							<Button
								size="small"
								disabled={!activeEnvId}
								onClick={() => void openCookieModal()}
							>
								Cookie
							</Button>
						</Flex>
					<Flex justify="space-between" align="center" gap={4} style={{marginBottom: 8}}>
						<Space size={4}>
							<Dropdown
								trigger={["click"]}
								getPopupContainer={() => document.body}
								menu={{
									items: [
										{
											key: "collection",
											label: "集合",
											onClick: () => {
												setNameModal({mode: "createCollection"});
												nameForm.setFieldsValue({name: ""});
											}
										},
										{
											key: "folder",
											label: "文件夹",
											disabled: !canCreate,
											onClick: () => {
												const colId = selectedCollectionId ?? collections[0]?.id;
												if (!colId) return;
												openCreateFolderModal(colId, contextParentId);
											}
										},
										{
											key: "request",
											label: "请求",
											disabled: !canCreate,
											onClick: () => {
												const colId = selectedCollectionId ?? collections[0]?.id;
												if (!colId) return;
												openCreateRequestModal(colId, contextParentId);
											}
										}
									]
								}}
							>
								<ActionButton action="add" />
							</Dropdown>
							<Button size="small" type={newVersion ? "primary" : "text"} title={newVersion ? "有新版本，点击查看" : "版本、合并与回收站"}
								onClick={() => void openCollaboration()}>协作{newVersion ? " •" : ""}</Button>
							<ActionButton action="collapse" disabled={expandedKeys.length === 0}
								onClick={() => setExpandedKeys([])}
							/>
						</Space>
						<Space size={4}>
							<ActionButton action="locate"
								disabled={!selectedFolderId && !selectedRequestId && !selectedCaseId && !selectedLoadtestId && !selectedHistoryId}
								title="定位到选中项"
								aria-label="定位到选中项"
								onClick={() => {
									pendingScrollToSelectedRef.current = true;
									setExpandedKeys((prev) =>
										mergeExpandedKeys(
											prev,
											keysToRevealSelection({
												collectionId: selectedCollectionId,
												folderId: selectedFolderId,
												requestId: selectedRequestId,
												caseId: selectedCaseId,
												historyId: selectedHistoryId,
												loadtestId: selectedLoadtestId,
												folders: selectedCollectionId
													? (trees[selectedCollectionId]?.folders ?? [])
													: []
											})
										)
									);
								}}
							/>
							<ActionButton action="import"
								title="导入"
								aria-label="导入 HTTP 数据"
								onClick={() => setImportOpen(true)}
							/>
							<ActionButton action="export"
								title="导出"
								aria-label="导出 HTTP 数据"
								onClick={() => setExportOpen(true)}
							/>
						</Space>
					</Flex>
					<Flex gap={8} align="center" style={{marginBottom: 8}}>
						<Select
							size="small"
							value={searchCollectionId}
							onChange={setSearchCollectionId}
							style={{width: 108, flex: "0 0 auto"}}
							options={[
								{value: ALL_COLLECTIONS, label: "全合集"},
								...collections.map((c) => ({value: c.id, label: c.name}))
							]}
						/>
						<Input
							size="small"
							allowClear
							placeholder="搜索"
							value={searchInput}
							onChange={(e) => setSearchInput(e.target.value)}
							style={{flex: 1, minWidth: 0}}
						/>
					</Flex>
					</div>
					<div className="http-client-tree-body" ref={treeBodyRef}>
					{treeData.length === 0 ? (
						<Empty description="暂无集合" />
					) : visibleTree.length === 0 ? (
						<Empty description="无匹配请求" />
					) : (
						<DirectoryTree
							ref={httpTreeRef}
							blockNode
							virtual
							motion={null}
							height={treeViewportHeight > 0 ? treeViewportHeight : undefined}
							itemHeight={HTTP_TREE_ITEM_HEIGHT}
							treeData={visibleTree}
							onSelect={handleSelect}
							onRightClick={({event, node}) => {
								const {kind, id} = parseKey(String(node.key));
								if (kind === "history" || kind === "historyItem") return;
								if (access.get(id)?.pathOnly) return;
								setTreeCtx({
									x: event.clientX,
									y: event.clientY,
									kind,
									id,
									title: String(node.title ?? "")
								});
							}}
							selectedKeys={selectedTreeKey ? [selectedTreeKey] : []}
							expandAction="doubleClick"
							expandedKeys={expandedKeys}
							onExpand={(keys) => setExpandedKeys(keys)}
							titleRender={(node) => {
								const {kind, id} = parseKey(String(node.key));
								const title = String(node.title ?? "");
								if (kind === "loadtest" && id === "root") {
									return (
										<span className="http-client-tree-col-title">
											<TruncatedTextPopover text={title} className="http-client-tree-col-name" />
											<Button
												type="text"
												size="small"
												className="http-client-tree-col-settings"
												icon={<PlusOutlined />}
												title="新建压测"
												aria-label="新建压测"
												onMouseDown={(e) => e.stopPropagation()}
												onClick={(e) => {
													e.stopPropagation();
													void handleCreateLoadtest();
												}}
											/>
										</span>
									);
								}
								const nodeAccess = access.get(id);
								if (kind !== "collection" || nodeAccess?.shared) {
									const prefix = nodeAccess?.personal ? "[个人] " : nodeAccess?.pathOnly ? "[路径] " :
										kind === "collection" ? (nodeAccess?.editor ? "[共享·编辑] " : "[共享·使用] ") : "";
									return <TruncatedTextPopover text={prefix + title} className="http-client-tree-node-label" />;
								}
								return (
									<span className="http-client-tree-col-title">
										<TruncatedTextPopover text={title} className="http-client-tree-col-name" />
										<Button
											type="text"
											size="small"
											className="http-client-tree-col-settings"
											icon={<SettingOutlined />}
											title="集合设置"
											aria-label="集合设置"
											onMouseDown={(e) => e.stopPropagation()}
											onFocus={(e) => e.stopPropagation()}
											onKeyDown={(e) => e.stopPropagation()}
											onClick={(e) => {
												e.stopPropagation();
												void openCollectionSettings(id);
											}}
										/>
									</span>
								);
							}}
						/>
					)}
					</div>
				</div>
				<div className="http-client-main">
					<RequestTabBar
						tabs={requestTabs}
						activeKey={activeRequestTabKey}
						onSelect={(key) => void selectRequestTab(key)}
						onClose={closeEditorTabs}
					/>
					<HttpClientWorkspace activeTabKey={activeRequestTabKey} response={draft && (
						response ? (
							<HttpResponsePanel
								response={response}
								resetKey={`${responseKey}:${responseTabsKey}`}
								saveAction={<Button size="small" disabled={Boolean(draft.historyScratch)} onClick={() => void handleSaveExample()}>保存为示例</Button>}
							/>
						) : (
							<Empty description="响应" />
						)
					)}>
					<div className={draft ? "http-client-editor http-client-editor-request" : "http-client-editor"}>
						{selectedLoadtestId && selectedLoadtestId !== "root" ? (
							<LoadtestPanel
								key={selectedLoadtestId}
								id={selectedLoadtestId}
								name={loadtests.find((item) => item.id === selectedLoadtestId)?.name}
								collections={owned}
								trees={ownedTrees}
								environmentId={activeEnvId}
								onDeleted={() => {
									setSelectedLoadtestId("root");
									void loadAll();
								}}
								onRenamed={(nextName) => {
									setLoadtests((prev) =>
										prev.map((item) => (item.id === selectedLoadtestId ? {...item, name: nextName} : item))
									);
								}}
							/>
						) : draft ? (
							<>
								<Flex className="http-client-request-bar" gap={8}>
									<Select
										value={draft.method}
										style={{width: 110}}
										disabled={Boolean(draft.caseId)}
										onChange={(v: HttpMethod) => patchDraft({method: v})}
										options={HTTP_METHODS.map((m) => ({value: m, label: m}))}
									/>
									<VarHintInput
										value={displayUrl(draft.url, draft.query)}
										placeholder="URL"
										disabled={Boolean(draft.caseId)}
										varNames={varNames}
										onChange={(text) => {
											const {pathUrl, query} = splitUrlQuery(text);
											patchDraft({
												url: pathUrl,
												query,
												path: syncPathItems(pathUrl, draft.path ?? [])
											});
										}}
										style={{flex: 1}}
									/>
									{sending ? (
										<Popconfirm
											title="确定终止这次请求？"
											okText="终止"
											cancelText="取消"
											onConfirm={handleAbortSend}
										>
											<Button danger icon={<LoadingOutlined spin />}>
												终止
											</Button>
										</Popconfirm>
									) : (
										<Button type="primary" icon={<SendOutlined />} disabled={loopRunning} onClick={() => void handleSend()}>
											发送
										</Button>
									)}
									{!sharedCollection && !draft.historyScratch && <Button disabled={sending} onClick={() => setLoopOpen(true)}>{loopRunning ? "循环执行中" : "循环执行"}</Button>}
								</Flex>
								<div className="http-client-request-scroll">
								<Text type="secondary" style={{display: "block", marginBottom: 8}}>
									{draft.historyScratch
										? "历史快照，未保存到集合。再次发送只用方法、URL、Headers 和 Body；Params / Auth / 前置后置不会带上。"
										: draft.caseId
											? `正在编辑用例「${draft.name}」。方法和 URL 跟随请求，不可修改。Query、Body 等可单独覆盖。`
											: sharedCollection ? "修改仅在个人工作区生效。隐藏的共享值可在此设置个人覆盖。"
												: "正在编辑请求定义。用例可单独覆盖 Query、Body 等，不能覆盖方法和 URL。"}
									{fieldSettings}
								</Text>
								<Tabs
									size="small"
									items={[
										{
											key: "params",
											label: "Params",
											children: (
												<>
													{(draft.path ?? []).length > 0 ? (
														<>
															<Text strong style={{display: "block", marginBottom: 8}}>
																Path
															</Text>
															<KvTable
																showRemark
																hideEnabled
																items={draft.path ?? []}
																onChange={(path) => patchDraft({path})}
																varNames={varNames}
																keyReadOnly
															/>
														</>
													) : null}
													<Text
														strong
														style={{
															display: "block",
															margin: (draft.path ?? []).length > 0 ? "16px 0 8px" : "0 0 8px"
														}}
													>
														Query
													</Text>
													<KvTable
														showRemark
														items={draft.query}
														onChange={(query) => patchDraft({query})}
														varNames={varNames}
													/>
												</>
											)
										},
										{
											key: "headers",
											label: "Headers",
											children: (
												<>
													<InheritPreview
														groups={previewGroupsFor("headers")}
														mode="headers"
														onToggle={(id, inherited) => onToggleInherit("headers", id, inherited)}
														disableToggle={Boolean(draft.caseId)}
														requests={allRequests}
													/>
													<LocalLayerHeading kind="headers" groups={previewGroupsFor("headers")} />
													<KvTable
														items={draft.headers}
														onChange={(headers) => patchDraft({headers})}
														generated={generatedContentTypeHeader(draft.bodyMode, [
															...inheritedMergedHeaders,
															...draft.headers
														])}
														varNames={varNames}
													/>
												</>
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
														onChange={(v: HttpBodyMode) => {
															if (v === "urlencoded" || v === "multipart") {
																patchDraft({
																	bodyMode: v,
																	formItems: formItemsAfterBodyModeChange(v, draft.formItems ?? [])
																});
																return;
															}
															patchDraft({bodyMode: v});
														}}
														options={[
															{value: "none", label: "none"},
															{value: "json", label: "json"},
															{value: "raw", label: "raw"},
															{value: "urlencoded", label: "urlencoded"},
															{value: "multipart", label: "multipart"}
														]}
													/>
													{draft.bodyMode !== "none" ? (
														<>
															<Text type="secondary" style={{display: "block", marginBottom: 4}}>
																示例（不发送）
															</Text>
															<Input.TextArea
																rows={4}
																value={draft.bodyExample ?? ""}
																placeholder="请求体示例，仅作说明，不会随请求发出"
																onChange={(e) => patchDraft({bodyExample: e.target.value})}
																style={{marginBottom: 8}}
															/>
														</>
													) : null}
													{draft.bodyMode === "urlencoded" || draft.bodyMode === "multipart" ? (
														<FormItemsEditor
															items={draft.formItems ?? []}
															onChange={(formItems) => patchDraft({formItems})}
															varNames={varNames}
															showKind={draft.bodyMode === "multipart"}
															files={multipartFiles}
												onPickFile={pickMultipartFile}
														/>
													) : draft.bodyMode === "json" || draft.bodyMode === "raw" ? (
														<JsonBodyEditor value={draft.bodyText} onChange={(bodyText) => patchDraft({bodyText})} varNames={varNames} />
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
															{value: "basic", label: "basic"},
														{value: "custom", label: "自定义"}
														]}
													/>
													{draft.authMode === "custom" ? (
														<>
															<VarHintInput
																placeholder="认证前缀，例如 MenuIntegration"
																value={draft.auth.scheme ?? ""}
																varNames={[]}
																onChange={(scheme) => patchDraft({auth: {...draft.auth, scheme}})}
															/>
															<VarHintInput
																password
																placeholder="输入 Token 或 {{变量名}}"
																value={draft.auth.token ?? ""}
																varNames={varNames}
																onChange={(token) => patchDraft({auth: {...draft.auth, token}})}
															/>
															<Text type="secondary">
																{"发送格式：Authorization: 前缀 Token。支持直接输入 Token 或 {{变量名}}；直接输入的 Token 会加密保存。前缀和密钥均无需尖括号。"}
															</Text>
														</>
													) : null}
													{draft.authMode === "bearer" ? (
														<VarHintInput
															placeholder="Token"
															value={draft.auth.token ?? ""}
															varNames={varNames}
															onChange={(token) => patchDraft({auth: {...draft.auth, token}})}
														/>
													) : null}
													{draft.authMode === "basic" ? (
														<>
															<VarHintInput
																placeholder="Username"
																value={draft.auth.username ?? ""}
																varNames={varNames}
																onChange={(username) =>
																	patchDraft({auth: {...draft.auth, username}})
																}
															/>
															<VarHintInput
																password
																placeholder="Password"
																value={draft.auth.password ?? ""}
																varNames={varNames}
																onChange={(password) =>
																	patchDraft({auth: {...draft.auth, password}})
																}
															/>
														</>
													) : null}
												</Space>
											)
										},
										{
											key: "preOps",
											label: "前置",
											children: (
												<>
													<InheritPreview
														groups={previewGroupsFor("pre")}
														mode="ops"
														onToggle={(id, inherited) => onToggleInherit("pre", id, inherited)}
														disableToggle={Boolean(draft.caseId)}
														requests={allRequests}
													/>
													<LocalLayerHeading kind="pre" groups={previewGroupsFor("pre")} />
													<OpsEditor
														phase="pre"
														ops={draft.preOps ?? []}
														onChange={(preOps) => patchDraft({preOps})}
														requests={allRequests}
														varNames={varNames}
														pasteRequests={pasteRequests}
													/>
												</>
											)
										},
										{
											key: "postOps",
											label: "后置",
											children: (
												<>
													<InheritPreview
														groups={previewGroupsFor("post")}
														mode="ops"
														onToggle={(id, inherited) => onToggleInherit("post", id, inherited)}
														disableToggle={Boolean(draft.caseId)}
														requests={allRequests}
													/>
													<LocalLayerHeading kind="post" groups={previewGroupsFor("post")} />
													<OpsEditor
														phase="post"
														ops={draft.postOps ?? []}
														onChange={(postOps) => patchDraft({postOps})}
														requests={allRequests}
														varNames={varNames}
														pasteRequests={pasteRequests}
													/>
												</>
											)
										},
										{
											key: "assert",
											label: "断言",
											children: (
												<AssertionEditor
													assertions={draft.assertions ?? []}
													onChange={(assertions) => patchDraft({assertions})}
													varNames={varNames}
												/>
											)
										},
										{key: "docs", label: "文档", children: docsTab}
									]}
								/>
								</div>
							</>
						) : selectedLoadtestId === "root" ? (
							<Empty description="选择或新建压测配置" />
						) : scopeDraft && access.get(scopeDraft.id)?.pathOnly ? (
							<Empty description="此目录仅用于定位共享内容，请选择已授权的下级项目" />
						) : scopeDraft ? (
							<>
								<Text style={{display: "block", marginBottom: 8}}>
									{scopeDraft.kind === "collection"
										? `合集「${scopeDraft.name}」的前置、后置和 Headers，子文件夹和请求默认可继承。`
										: `文件夹「${scopeDraft.name}」的前置、后置和 Headers。`}
									{fieldSettings}
								</Text>
								<Tabs
									size="small"
									items={[
										{
											key: "preOps",
											label: "前置",
											children:
												scopeDraft.kind === "collection" ? (
													<OpsEditor
														phase="pre"
														ops={scopeDraft.preOps}
														onChange={(preOps) => setScopeDraft({...scopeDraft, preOps})}
														requests={allRequests}
														varNames={varNames}
														pasteRequests={pasteRequests}
													/>
												) : (
													<>
														<InheritPreview
															groups={previewGroupsFor("pre")}
															mode="ops"
															onToggle={(id, inherited) => onToggleInherit("pre", id, inherited)}
															requests={allRequests}
														/>
														<LocalLayerHeading kind="pre" groups={previewGroupsFor("pre")} />
														<OpsEditor
															phase="pre"
															ops={scopeDraft.preOps}
															onChange={(preOps) => setScopeDraft({...scopeDraft, preOps})}
															requests={allRequests}
															varNames={varNames}
															pasteRequests={pasteRequests}
														/>
													</>
												)
										},
										{
											key: "postOps",
											label: "后置",
											children:
												scopeDraft.kind === "collection" ? (
													<OpsEditor
														phase="post"
														ops={scopeDraft.postOps}
														onChange={(postOps) => setScopeDraft({...scopeDraft, postOps})}
														requests={allRequests}
														varNames={varNames}
														pasteRequests={pasteRequests}
													/>
												) : (
													<>
														<InheritPreview
															groups={previewGroupsFor("post")}
															mode="ops"
															onToggle={(id, inherited) => onToggleInherit("post", id, inherited)}
															requests={allRequests}
														/>
														<LocalLayerHeading kind="post" groups={previewGroupsFor("post")} />
														<OpsEditor
															phase="post"
															ops={scopeDraft.postOps}
															onChange={(postOps) => setScopeDraft({...scopeDraft, postOps})}
															requests={allRequests}
															varNames={varNames}
															pasteRequests={pasteRequests}
														/>
													</>
												)
										},
										{
											key: "headers",
											label: "Headers",
											children:
												scopeDraft.kind === "collection" ? (
													<KvTable
														items={scopeDraft.headers}
														onChange={(headers) => setScopeDraft({...scopeDraft, headers})}
														varNames={varNames}
													/>
												) : (
													<>
														<InheritPreview
															groups={previewGroupsFor("headers")}
															mode="headers"
															onToggle={(id, inherited) =>
																onToggleInherit("headers", id, inherited)
															}
															requests={allRequests}
														/>
														<LocalLayerHeading kind="headers" groups={previewGroupsFor("headers")} />
														<KvTable
															items={scopeDraft.headers}
															onChange={(headers) => setScopeDraft({...scopeDraft, headers})}
															varNames={varNames}
														/>
													</>
												)
										}
									]}
								/>
							</>
						) : (
							<Empty description="选择集合、文件夹或请求" />
						)}
					</div>
					</HttpClientWorkspace>
				</div>
			</Flex>

			{treeCtx
				? createPortal(
						<ConfigProvider getPopupContainer={() => document.body}>
							<div
								ref={treeMenuRef}
								className="http-client-tree-ctx"
								onContextMenu={(e) => e.preventDefault()}
							>
								<Menu
									selectable={false}
									items={treeContextItems(treeCtx.kind, treeCtx.id, treeCtx.title)}
									onClick={({key}) => {
										if (key !== "delete") setTreeCtx(null);
									}}
								/>
							</div>
						</ConfigProvider>,
						document.body
					)
				: null}

   {draft && !sharedCollection && !draft.historyScratch && <LoopExecutionModal
    key={`${draft.id}:${draft.caseId ?? ""}`} open={loopOpen} source={draft}
    environments={environments.filter(e => !e.shared)} environmentId={environments.some(e => e.shared && e.id === activeEnvId) ? null : activeEnvId} onClose={() => setLoopOpen(false)}
    beforeStart={async () => {
     await flushDraft();
     await flushScope();
     if (draftRef.current && persistKey(draftRef.current) !== lastSavedRef.current) throw new Error("源请求保存失败，循环未启动");
     if (scopeRef.current && JSON.stringify(scopeRef.current) !== lastScopeKey.current) throw new Error("源处理器保存失败，循环未启动");
    }} onRunningChange={setLoopRunning}
    inheritedAssertions={draft.caseId ? draft.requestLayer?.assertions : undefined}
    inheritedPreOps={buildInheritPreviewGroups(requestAncestors, "pre", skipFrom(draft)).filter(g => g.inherited).flatMap(g => g.ops ?? []).concat(draft.caseId && draft.requestLayer ? draft.requestLayer.preOps : [])}
    inheritedPostOps={buildInheritPreviewGroups(requestAncestors, "post", skipFrom(draft)).filter(g => g.inherited).flatMap(g => g.ops ?? []).concat(draft.caseId && draft.requestLayer ? draft.requestLayer.postOps : [])}
    requests={allRequests.filter(r => !r.shared)} varNames={varNames} sending={sending}
   />}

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
									: nameModal?.mode === "createCase"
										? "新建用例"
										: nameModal?.mode === "renameCase"
											? "重命名用例"
											: nameModal?.mode === "renameLoadtest"
												? "重命名压测"
												: "重命名请求"
				}
				open={!!nameModal}
				onCancel={() => setNameModal(null)}
				onOk={() => void handleNameOk()}
				confirmLoading={nameSubmitting}
				destroyOnClose
			>
				<Form form={nameForm} layout="vertical">
					{nameModal &&
						(nameModal.mode === "createFolder" || nameModal.mode === "createRequest") && (
							<>
								<Form.Item
									name="collectionId"
									label="集合"
									rules={[{required: true, message: "请选择集合"}]}
								>
									<Select
										options={collections.map((c) => ({value: c.id, label: c.name, disabled:
											!canAddHttpChild(c) && !trees[c.id]?.folders.some(canAddHttpChild)}))}
										onChange={id => nameForm.setFieldValue("parentId", canAddHttpChild(access.get(id)) ? PARENT_ROOT : trees[id]?.folders.find(canAddHttpChild)?.id)}
									/>
								</Form.Item>
								<Form.Item name="parentId" label="父文件夹">
									<Select
										options={parentFolderOptions}
										optionRender={(option) => (
											<span style={{paddingLeft: (option.data.depth ?? 0) * 16}}>
												{option.data.name}
											</span>
										)}
									/>
								</Form.Item>
							</>
						)}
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
							collectionIds: selectedCollectionId && !sharedCollection ? [selectedCollectionId] : [],
							environmentIds: activeEnvId && environments.some(e => e.id === activeEnvId && !e.shared) ? [activeEnvId] : []
						});
					}
				}}
			>
				<Form
					form={exportForm}
					layout="vertical"
					initialValues={{collectionIds: [], environmentIds: [], platform: "native"}}
				>
					<Form.Item name="platform" label="平台">
						<Select
							options={[
								{value: "native", label: "本项目"},
								{value: "postman", label: "Postman"},
								{value: "apifox", label: "Apifox"},
								{value: "openapi", label: "OpenAPI"}
							]}
						/>
					</Form.Item>
					<Form.Item name="collectionIds" label="集合">
						<Select
							mode="multiple"
							options={owned.map((c) => ({value: c.id, label: c.name}))}
						/>
					</Form.Item>
					{exportPlatform !== "openapi" && (
						<Form.Item name="environmentIds" label="环境">
							<Select
								mode="multiple"
								options={environments.filter(e => !e.shared).map((e) => ({value: e.id, label: e.name}))}
							/>
						</Form.Item>
					)}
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
					resetImportStep();
				}}
				onOk={() => void (importStep === 1 ? handlePreview() : handleCommit())}
				confirmLoading={importSubmitting}
				okText={importStep === 1 ? "预览" : "导入"}
				destroyOnClose
			>
				{importStep === 1 ? (
					<Form form={importForm} layout="vertical" initialValues={{platform: "native"}}>
						<Form.Item name="platform" label="来源平台">
							<Select
								options={[
									{value: "native", label: "本项目"},
									{value: "postman", label: "Postman"},
									{value: "apifox", label: "Apifox"},
									{value: "openapi", label: "OpenAPI"},
									{value: "springboot", label: "Spring Boot Swagger"}
								]}
							/>
						</Form.Item>
						{importPlatform === "springboot" ? (
							<>
								<Form.Item
									name="url"
									label="服务地址"
									rules={[{required: true, message: "请输入服务地址"}]}
								>
									<Input placeholder="http://localhost:8080" />
								</Form.Item>
								<Form.Item name="swaggerUsername" label="文档账号">
									<Input placeholder="需要认证时填写" />
								</Form.Item>
								<Form.Item name="swaggerPassword" label="文档密码">
									<Password placeholder="需要认证时填写" />
								</Form.Item>
							</>
						) : (
							<>
								<Upload
									accept={importPlatform === "native" ? ".zip" : ""}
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
									<Button icon={<UploadOutlined />}>
										{importPlatform === "native" ? "选择 zip" : "选择文件"}
									</Button>
								</Upload>
								<Form.Item
									name="password"
									label="密钥"
									style={{marginTop: 12}}
									rules={
										importPlatform === "native"
											? [{required: true, min: 6, message: "至少 6 位"}]
											: [
													{required: false},
													{
														validator: (_: unknown, value: string) => {
															if (
																importFileList.length > 0 &&
																value &&
																value.length < 6
															) {
																return Promise.reject(new Error("至少 6 位"));
															}
															return Promise.resolve();
														}
													}
												]
									}
								>
									<Password />
								</Form.Item>
							</>
						)}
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
				okButtonProps={{disabled: environments.length === 0}}
				width={720}
			>
				{environments.length === 0 && matrixRows.length === 0 ? (
					<Text type="secondary">请先从环境选择器添加环境</Text>
				) : (
					<>
						<EnvVarMatrixEditor
							environments={environments}
							rows={matrixRows}
							expandedKeys={matrixExpanded}
							onExpandedKeysChange={setMatrixExpanded}
							onChange={setMatrixRows}
						/>
						<Button
							type="dashed"
							block
							style={{marginTop: 12}}
							onClick={() => {
								matrixUidRef.current += 1;
								const uid = `new-${matrixUidRef.current}`;
								setMatrixRows((prev) => [
									...prev,
									{uid, key: "", defaultValue: "", values: emptyValues(environments.map((e) => e.id))}
								]);
								setMatrixExpanded((prev) => [...prev, uid]);
							}}
						>
							添加变量
						</Button>
					</>
				)}
			</Modal>

			<Modal
				title="添加环境"
				open={createEnvOpen}
				onCancel={() => setCreateEnvOpen(false)}
				onOk={() => void createEnv()}
				okButtonProps={{disabled: !envName.trim()}}
			>
				<Input
					placeholder="环境名称"
					value={envName}
					onChange={(e) => setEnvName(e.target.value)}
					style={{marginBottom: 12}}
				/>
				<Text type="secondary" style={{display: "block", marginBottom: 8}}>
					变量名与其他环境保持一致，未填写则使用默认值
				</Text>
				{createVarRows.map((row, i) => (
					<Flex key={i} gap={8} style={{marginBottom: 8}}>
						<Input
							placeholder="变量名"
							value={row.key}
							disabled={row.locked}
							onChange={(e) =>
								setCreateVarRows((prev) =>
									prev.map((r, idx) => (idx === i ? {...r, key: e.target.value} : r))
								)
							}
						/>
						<Input
							placeholder={envValuePlaceholder(row.defaultValue)}
							value={row.value}
							onChange={(e) =>
								setCreateVarRows((prev) =>
									prev.map((r, idx) => (idx === i ? {...r, value: e.target.value} : r))
								)
							}
						/>
						{row.locked ? null : (
							<Button
								type="text"
								icon={<DeleteOutlined />}
								onClick={() => setCreateVarRows((prev) => prev.filter((_, idx) => idx !== i))}
							/>
						)}
					</Flex>
				))}
				<Button
					type="dashed"
					block
					onClick={() =>
						setCreateVarRows((prev) => [
							...prev,
							{key: "", value: "", locked: false, defaultValue: ""}
						])
					}
				>
					添加变量
				</Button>
			</Modal>

			<Modal
				title={settingsCollection ? `${settingsCollection.name} 设置` : "集合设置"}
				open={colVarsOpen}
				onCancel={closeCollectionSettings}
				onOk={() => void saveColVars()}
			>
				{settingsCollection ? (
					<Flex gap={8} align="center" style={{marginBottom: 12}} wrap>
						<Switch
							size="small"
							checked={settingsCollection.mockEnabled}
							onChange={(v) =>
								void handleMock(
									settingsCollection.id,
									v,
									mockPortDraft ?? settingsCollection.mockPort
								)
							}
						/>
						<Text type="secondary">Mock</Text>
						<InputNumber
							size="small"
							min={1}
							max={65535}
							value={mockPortDraft ?? settingsCollection.mockPort}
							onChange={(v) => {
								if (typeof v === "number") setMockPortDraft(v);
							}}
							onBlur={() => {
								const port = mockPortDraft ?? settingsCollection.mockPort;
								if (port === settingsCollection.mockPort) return;
								void handleMock(settingsCollection.id, settingsCollection.mockEnabled, port);
							}}
						/>
					</Flex>
				) : null}
				{settingsCollection?.swaggerSourceUrl ? (
					<>
						<Divider style={{margin: "8px 0 12px"}} />
						<Text type="secondary" style={{display: "block", marginBottom: 8}}>
							Spring Boot 文档地址
						</Text>
						<Input
							placeholder="http(s)://host:port"
							value={swaggerUrlDraft}
							onChange={(e) => setSwaggerUrlDraft(e.target.value)}
							onBlur={() => void saveSwaggerSourceUrl()}
							style={{marginBottom: 8}}
						/>
						<Flex gap={8} style={{marginBottom: 8}}>
							<Input
								placeholder="文档账号（可选）"
								value={swaggerUserDraft}
								onChange={(e) => setSwaggerUserDraft(e.target.value)}
								onBlur={() => void saveSwaggerSourceUrl()}
							/>
							<Password
								placeholder="文档密码"
								value={swaggerPassDraft}
								onChange={(e) => setSwaggerPassDraft(e.target.value)}
								onBlur={() => void saveSwaggerSourceUrl()}
							/>
						</Flex>
						<Button
							danger
							block
							loading={swaggerPruneLoading}
							onClick={() => void openSwaggerPrunePreview()}
						>
							清除文档中不存在的接口
						</Button>
					</>
				) : null}
				<Divider style={{margin: "8px 0 12px"}} />
				<Text type="secondary" style={{display: "block", marginBottom: 8}}>
					集合变量
				</Text>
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
							placeholder="value"
							value={row.value}
							onChange={(e) =>
								setColVarRows((prev) => prev.map((r, idx) => (idx === i ? {...r, value: e.target.value} : r)))
							}
						/>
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
					onClick={() => setColVarRows((prev) => [...prev, {key: "", value: ""}])}
				>
					添加变量
				</Button>
			</Modal>

			<Modal
				title="将删除以下接口"
				open={swaggerPruneOpen}
				okText="删除"
				okButtonProps={{danger: true, loading: swaggerPruneSubmitting}}
				cancelText="取消"
				width={720}
				onCancel={() => {
					if (swaggerPruneSubmitting) return;
					setSwaggerPruneOpen(false);
				}}
				onOk={() => void confirmSwaggerPrune()}
			>
				<Text type="secondary" style={{display: "block", marginBottom: 12}}>
					这些接口在当前文档中不存在，确认后会从本地集合中删除。
				</Text>
				<Table
					size="small"
					pagination={false}
					scroll={{y: 360}}
					rowKey={(r) => `${r.method}\n${r.url}\n${r.folderPath.join("/")}`}
					dataSource={swaggerPruneRows}
					columns={[
						{title: "方法", dataIndex: "method", width: 80},
						{title: "名称", dataIndex: "name", ellipsis: true},
						{title: "URL", dataIndex: "url", ellipsis: true},
						{
							title: "路径",
							dataIndex: "folderPath",
							ellipsis: true,
							render: (path: string[]) => (path.length ? path.join(" / ") : "根目录")
						}
					]}
				/>
			</Modal>

			<Modal
				title="Cookie"
				open={cookieModalOpen}
				onCancel={() => setCookieModalOpen(false)}
				footer={null}
				width={720}
			>
				<Flex gap={8} align="center" style={{marginBottom: 12}} wrap>
					<Text>自动 Cookie</Text>
					<Switch size="small" checked={cookieAuto} onChange={(v) => void handleCookieAuto(v)} />
					<Popconfirm title="清空当前环境全部 Cookie？" onConfirm={() => void handleClearCookies()}>
						<Button size="small" danger>
							清空全部
						</Button>
					</Popconfirm>
				</Flex>
				{cookieRows.map((row) => (
					<Flex key={row.id} gap={8} style={{marginBottom: 8}} wrap>
						<Input
							placeholder="name"
							value={row.name}
							style={{flex: 1, minWidth: 100}}
							onChange={(e) => patchCookieRow(row.id, {name: e.target.value})}
							onBlur={() => saveCookieRow(row.id)}
						/>
						<Input
							placeholder="value"
							value={row.value}
							style={{flex: 1, minWidth: 100}}
							onChange={(e) => patchCookieRow(row.id, {value: e.target.value})}
							onBlur={() => saveCookieRow(row.id)}
						/>
						<Input
							placeholder="domain"
							value={row.domain}
							style={{flex: 1, minWidth: 100}}
							onChange={(e) => patchCookieRow(row.id, {domain: e.target.value})}
							onBlur={() => saveCookieRow(row.id)}
						/>
						<Input
							placeholder="path"
							value={row.path}
							style={{width: 90}}
							onChange={(e) => patchCookieRow(row.id, {path: e.target.value})}
							onBlur={() => saveCookieRow(row.id)}
						/>
						<Popconfirm title="删除该 Cookie？" onConfirm={() => void handleDeleteCookie(row.id)}>
							<Button type="text" icon={<DeleteOutlined />} />
						</Popconfirm>
					</Flex>
				))}
				<Flex gap={8} style={{marginTop: 8}} wrap>
					<Input
						placeholder="name"
						value={cookieAdd.name}
						style={{flex: 1, minWidth: 100}}
						onChange={(e) => setCookieAdd((prev) => ({...prev, name: e.target.value}))}
					/>
					<Input
						placeholder="value"
						value={cookieAdd.value}
						style={{flex: 1, minWidth: 100}}
						onChange={(e) => setCookieAdd((prev) => ({...prev, value: e.target.value}))}
					/>
					<Input
						placeholder="domain"
						value={cookieAdd.domain}
						style={{flex: 1, minWidth: 100}}
						onChange={(e) => setCookieAdd((prev) => ({...prev, domain: e.target.value}))}
					/>
					<Input
						placeholder="path"
						value={cookieAdd.path}
						style={{width: 90}}
						onChange={(e) => setCookieAdd((prev) => ({...prev, path: e.target.value}))}
					/>
					<Button type="dashed" onClick={() => void handleAddCookie()}>
						添加
					</Button>
				</Flex>
			</Modal>
		</div>
	);
}
