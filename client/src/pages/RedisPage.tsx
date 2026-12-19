import {isReceived, useRefreshOnReturn} from "./connectionSharing";
import {useCallback, useEffect, useMemo, useRef, useState, type Key} from "react";
import {
	Alert,
	Button,
	Card,
	Flex,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Select,
	Space,
	Spin,
	Switch,
	Tag,
	Tree,
	Typography,
	message
} from "antd";
import {
	DeleteOutlined,
	LockFilled,
	ReloadOutlined,
	UnlockOutlined
} from "@ant-design/icons";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import type {DataNode} from "antd/es/tree";
import redis from "../http/redis.ts";
import preferences from "../http/redisPreferences.ts";
import TruncatedTextPopover from "../components/TruncatedTextPopover.tsx";
import {
	LOAD_MORE_KEY_PREFIX,
	collectFolderKeysInTree,
	collectLeafRedisKeysFromChecked,
	collectLoadedDescendantLeafKeys,
	folderNodeKey,
	getExpandedDescendantFolderKeys,
	isDescendantFolderNodeKey,
	isLeafTreeKey,
	pruneExpandedKeysAfterSubtreeReload,
	mergeAppendTreeChildren,
	parseFolderNodeKey,
	redisKeyFromLeafNodeKey,
	removeLeafKeysFromTree,
	rootLoadMoreKey,
	scanNodesToDataNodes,
	updateNodeChildren
} from "../utils/redisTreeUi.ts";
import RedisConnections, {useRedisOverviews} from "../components/redis/RedisConnections.tsx";
import {ActionButton} from "../components/PanelControls.tsx";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import "./RedisPage.css";
import StringEditor from "../components/redis/StringEditor.tsx";
import HashEditor from "../components/redis/HashEditor.tsx";
import ListEditor from "../components/redis/ListEditor.tsx";
import SetEditor from "../components/redis/SetEditor.tsx";
import ZSetEditor from "../components/redis/ZSetEditor.tsx";
import RedisServerInfoDrawer from "../components/redis/RedisServerInfoDrawer.tsx";
import RedisBatchDrawer from "../components/redis/RedisBatchDrawer.tsx";
import {buildDbSelectOptions} from "../utils/redisOverview.ts";
import {chunkKeys, formatMemoryBytes, formatRedisTtl} from "../utils/redisMetaFormat.ts";

const {Text} = Typography;

function buildFolderRawPrefix(prefixPath: string[], delimiter: string): string {
	if (prefixPath.length === 0) return "";
	return prefixPath.join(delimiter) + delimiter;
}

function keyIsUnderFolder(key: string, folderPath: string[], delimiter: string): boolean {
	const rawPrefix = buildFolderRawPrefix(folderPath, delimiter);
	return rawPrefix ? key.startsWith(rawPrefix) : false;
}

type TreeMeta = {cursor: string; hasMore: boolean};

type RedisLeafNode = DataNode & {keyType?: string; ttl?: number};

const REDIS_KEY_TYPE_TAG_COLOR: Record<string, string> = {
	string: "blue",
	hash: "purple",
	list: "cyan",
	set: "green",
	zset: "gold",
	none: "red"
};

function redisLeafKeyType(node: DataNode): string | undefined {
	return (node as RedisLeafNode).keyType;
}

function redisLeafTtl(node: DataNode): number | undefined {
	return (node as RedisLeafNode).ttl;
}

function leafKeysNeedingMemory(nodes: DataNode[]): string[] {
	const keys: string[] = [];
	for (const node of nodes) {
		const nodeKey = String(node.key);
		if (!isLeafTreeKey(nodeKey)) continue;
		if (redisLeafKeyType(node) === "none") continue;
		keys.push(redisKeyFromLeafNodeKey(nodeKey));
	}
	return keys;
}

function checkedKeysFromTreeEvent(
	checked: Key[] | {checked?: Key[]},
	info?: {checked?: unknown}
): Key[] {
	const raw = Array.isArray(info?.checked)
		? info.checked
		: Array.isArray(checked)
			? checked
			: (checked.checked ?? []);
	return raw.filter((k) => {
		const s = String(k);
		return isLeafTreeKey(s) || s.startsWith("folder:");
	});
}

function RedisFolderTitle({
	name,
	nodeKey,
	loading,
	deleting,
	onRefresh,
	onDelete
}: {
	name: string;
	nodeKey: string;
	loading: boolean;
	deleting: boolean;
	onRefresh: (nodeKey: string) => void;
	onDelete: (nodeKey: string) => void;
}) {
	return (
		<Flex align="center" justify="space-between" gap={4} className="redis-folder-title">
			<Text ellipsis className="redis-folder-title__name">
				{name}
			</Text>
			<Space size={0} onClick={(e) => e.stopPropagation()}>
				<Button
					type="text"
					size="small"
					className="redis-folder-title__btn"
					icon={<ReloadOutlined />}
					loading={loading}
					title="刷新文件夹"
					aria-label={`刷新文件夹 ${name}`}
					onClick={(e) => {
						e.stopPropagation();
						onRefresh(nodeKey);
					}}
				/>
				<Popconfirm
					title={`删除文件夹「${name}」及其下所有 Key？`}
					description="此操作不可恢复"
					okText="删除"
					okButtonProps={{danger: true}}
					onConfirm={() => onDelete(nodeKey)}
				>
					<Button
						type="text"
						size="small"
						danger
						className="redis-folder-title__btn"
						icon={<DeleteOutlined />}
						loading={deleting}
						title="删除文件夹"
						aria-label={`删除文件夹 ${name}`}
						onClick={(e) => e.stopPropagation()}
					/>
				</Popconfirm>
			</Space>
		</Flex>
	);
}

function decorateTreeTitles(
	nodes: DataNode[],
	opts: {
		refreshingFolderKey: string | null;
		deletingFolderKey: string | null;
		memoryByKey: Record<string, number | null>;
		onRefreshFolder: (nodeKey: string) => void;
		onDeleteFolder: (nodeKey: string) => void;
	}
): DataNode[] {
	return nodes.map((n) => {
		const key = String(n.key);
		if (isLeafTreeKey(key)) {
			const redisKey = redisKeyFromLeafNodeKey(key);
			const keyType = redisLeafKeyType(n);
			return {
				...n,
				title: (
					<RedisKeyLabel
						value={redisKey}
						keyType={keyType}
						ttl={redisLeafTtl(n)}
						memory={keyType === "none" ? null : opts.memoryByKey[redisKey]}
					/>
				)
			};
		}
		if (key.startsWith("folder:")) {
			const parsed = parseFolderNodeKey(key);
			return {
				...n,
				title: (
					<RedisFolderTitle
						name={parsed?.name ?? key}
						nodeKey={key}
						loading={opts.refreshingFolderKey === key}
						deleting={opts.deletingFolderKey === key}
						onRefresh={opts.onRefreshFolder}
						onDelete={opts.onDeleteFolder}
					/>
				),
				children: n.children
					? decorateTreeTitles(n.children as DataNode[], opts)
					: n.children
			};
		}
		return n;
	});
}

function RedisKeyLabel({
	value,
	keyType,
	ttl,
	memory
}: {
	value: string;
	keyType?: string;
	ttl?: number;
	memory?: number | null;
}) {
	const memoryText =
		memory === undefined ? "…" : memory === null ? null : formatMemoryBytes(memory);
	return (
		<Flex align="center" gap={6} className="redis-key-item-meta">
			{keyType !== undefined && (
				<Tag color={REDIS_KEY_TYPE_TAG_COLOR[keyType]}>{keyType === "none" ? "过期" : keyType}</Tag>
			)}
			<TruncatedTextPopover
				text={value}
				className="redis-key-item-text"
				contentClassName="redis-key-tooltip-content"
			/>
			{typeof ttl === "number" && (
				<Text type="secondary" className="redis-key-item-meta__ttl">
					{formatRedisTtl(ttl)}
				</Text>
			)}
			{memoryText !== null && (
				<Text type="secondary" className="redis-key-item-meta__mem">
					{memoryText}
				</Text>
			)}
		</Flex>
	);
}

function getDetailValue(detail: RedisTool.KeyDetail): unknown {
	switch (detail.type) {
		case "string":
			return detail.value;
		case "hash":
			return detail.value;
		case "list":
			return detail.value;
		case "set":
			return detail.value;
		case "zset":
			return detail.value;
	}
}

export default function RedisPage() {
	const keepAliveActive = useKeepAliveActive();
	const [loading, setLoading] = useState(true);
	const [connections, setConnections] = useState<RedisTool.Connection[]>([]);
	const [activeId, setActiveId] = useState("");
	const [selectedDb, setSelectedDb] = useState(0);
	const [selectedDbPreferences, setSelectedDbPreferences] = useState<Record<string, number>>({});
	const [dbSaving, setDbSaving] = useState(false);
	const dbSaveInFlightRef = useRef(false);
	const {entries, invalidate, loadOverview} = useRedisOverviews();
	const overview = entries[activeId]?.overview;
	const [refreshing, setRefreshing] = useState(false);
	const configRequest = useRef(0);
	const detailRequest = useRef(0);
	// 覆盖连接后保留编辑器草稿，直到用户明确重新选库。
	const [stale, setStale] = useState(false);
	const pendingDb = useRef("");
	const currentConnections = useRef(connections);
	currentConnections.current = connections;
	const [infoOpen, setInfoOpen] = useState(false);
	const [infoConnectionId, setInfoConnectionId] = useState("");
	const [infoOverview, setInfoOverview] = useState<RedisTool.Overview | null>(null);
	const [infoOverviewLoading, setInfoOverviewLoading] = useState(false);
	const [batchOpen, setBatchOpen] = useState(false);
	const [batchVersion, setBatchVersion] = useState(0);
	const infoOverviewReqRef = useRef(0);
	const activeConnectionScope = activeId ? `${activeId}::db:${selectedDb}` : "";
	const activeConnectionScopeRef = useRef(activeConnectionScope);
	activeConnectionScopeRef.current = stale ? "" : activeConnectionScope;
	const [filterInput, setFilterInput] = useState("");
	const [filterLocked, setFilterLocked] = useState(false);
	const filterInputRef = useRef("");
	const filterPreferenceWriteRef = useRef(Promise.resolve());
	filterInputRef.current = filterInput;
	const [treeData, setTreeData] = useState<DataNode[]>([]);
	const [expandedKeys, setExpandedKeys] = useState<Key[]>([]);
	const [rootMeta, setRootMeta] = useState<TreeMeta>({cursor: "0", hasMore: false});
	const [treeLoading, setTreeLoading] = useState(false);
	const [refreshingFolderKey, setRefreshingFolderKey] = useState<string | null>(null);
	const [deletingFolderKey, setDeletingFolderKey] = useState<string | null>(null);
	const treeMetaRef = useRef<Map<string, TreeMeta>>(new Map());
	const treeDataRef = useRef<DataNode[]>([]);
	const [checkedKeys, setCheckedKeys] = useState<Key[]>([]);
	const [memoryByKey, setMemoryByKey] = useState<Record<string, number | null>>({});
	const memoryEpochRef = useRef(0);
	const [selectedKey, setSelectedKey] = useState("");
	const [keyDetail, setKeyDetail] = useState<RedisTool.KeyDetail | null>(null);
	const [detailLoading, setDetailLoading] = useState(false);

	const [connModalOpen, setConnModalOpen] = useState(false);
	const [editingConn, setEditingConn] = useState<RedisTool.Connection | null>(null);
	const [keyModalOpen, setKeyModalOpen] = useState(false);
	const [ttlEdit, setTtlEdit] = useState<number | null>(null);
	const [keyExpired, setKeyExpired] = useState(false);
	const [valueRefreshing, setValueRefreshing] = useState(false);
	const [valueRefreshKey, setValueRefreshKey] = useState(0);

	const [connForm] = Form.useForm<RedisTool.ConnectionInput>();
	const [keyForm] = Form.useForm<{ key: string; type: RedisTool.KeyType; value: string; ttl?: number }>();

	const persistFilterPreference = useCallback((preference: {locked: boolean; value: string}) => {
		filterPreferenceWriteRef.current = filterPreferenceWriteRef.current
			.catch(() => undefined)
			.then(async () => {
				const res = await preferences.setRedisKeyFilterPreference(preference);
				if (res.code !== 200) message.error(res.message);
			});
	}, []);

	const invalidateConnections = useCallback((ids: string[]) => {
		if (!ids.length) return;
		invalidate(ids);
		if (ids.includes(pendingDb.current)) pendingDb.current = "";
		if (ids.includes(infoConnectionId)) {
			infoOverviewReqRef.current++;
			setInfoOpen(false);
			setInfoOverview(null);
		}
		if (editingConn && ids.includes(editingConn.id)) setConnModalOpen(false);
		setBatchOpen(false);
		setBatchVersion(version => version + 1);
		if (ids.includes(activeId)) {
			activeConnectionScopeRef.current = "";
			memoryEpochRef.current++;
			detailRequest.current++;
			setStale(true);
			setTreeLoading(false);
			setDetailLoading(false);
			setValueRefreshing(false);
			setKeyModalOpen(false);
		}
	}, [activeId, editingConn, infoConnectionId, invalidate]);

	const refreshConnections = useCallback(async (opened: string[] = []) => {
		const request = ++configRequest.current;
		setRefreshing(true);
		try {
			const res = await redis.getConfigStatus();
			if (request !== configRequest.current) return;
			if (res.code !== 200 || !res.result) {
				message.error(res.message);
				return;
			}
			const list = res.result.connections;
			const next = new Map(list.map(item => [item.id, item]));
			const changed = currentConnections.current.filter(old => {
				const item = next.get(old.id);
				return !item || item.updateAt !== old.updateAt || item.host !== old.host || item.port !== old.port
					|| item.tls !== old.tls || item.keyDelimiter !== old.keyDelimiter;
			});
			invalidateConnections(changed.map(item => item.id));
			setConnections(list);
			if (opened.length) {
				await Promise.all(opened.filter(id => next.has(id)).map(loadOverview));
				if (request !== configRequest.current) return;
			}
			return list;
		} finally {
			if (request === configRequest.current) setRefreshing(false);
		}
	}, [invalidateConnections, loadOverview]);

	useRefreshOnReturn(refreshConnections);
	useDataImportSuccess("redis", detail => {
		const names = detail.overwritten.redis ?? [];
		invalidateConnections(connections.filter(item => !isReceived(item) && names.includes(item.name)).map(item => item.id));
		void refreshConnections();
	});

	useEffect(() => {
		const initial = refreshConnections();
		const initialRequest = configRequest.current;
		Promise.all([
			initial,
			preferences.getRedisKeyFilterPreference(),
			preferences.getRedisSelectedDbPreferences()
		])
			.then(([list, preferenceRes, dbPreferencesRes]) => {
				const first = list?.[0];
				if (first && configRequest.current === initialRequest) {
					setActiveId(first.id);
					setSelectedDb(dbPreferencesRes.result?.[first.id] ?? first.db ?? 0);
					void loadOverview(first.id);
				}
				if (preferenceRes.code === 200 && preferenceRes.result) {
					setFilterLocked(preferenceRes.result.locked);
					setFilterInput(preferenceRes.result.value);
				}
				if (dbPreferencesRes.code === 200 && dbPreferencesRes.result) {
					setSelectedDbPreferences(dbPreferencesRes.result);
				}
			})
			.finally(() => setLoading(false));
		// eslint-disable-next-line react-hooks/exhaustive-deps -- initial load only
	}, []);

	const selectDb = async (id: string, db: number) => {
		if (!id || dbSaveInFlightRef.current || (!stale && id === activeId && db === selectedDb)) return;
		const nextPreferences = {...selectedDbPreferences, [id]: db};
		pendingDb.current = id;
		dbSaveInFlightRef.current = true;
		setDbSaving(true);
		try {
			const res = await preferences.setRedisSelectedDbPreferences(nextPreferences);
			if (pendingDb.current !== id) return;
			if (res.code !== 200) {
				message.error(res.message);
				return;
			}
			setSelectedDbPreferences(nextPreferences);
			setStale(false);
			setActiveId(id);
			setSelectedDb(db);
		} finally {
			pendingDb.current = "";
			dbSaveInFlightRef.current = false;
			setDbSaving(false);
		}
	};

	const loadInfoOverview = useCallback(async (connectionId: string) => {
		if (!connectionId) {
			setInfoOverview(null);
			return;
		}
		const reqId = ++infoOverviewReqRef.current;
		setInfoOverviewLoading(true);
		try {
			const res = await redis.getOverview(connectionId);
			if (reqId !== infoOverviewReqRef.current) return;
			if (res.code !== 200 || !res.result) {
				message.error(res.message);
				setInfoOverview(null);
				return;
			}
			setInfoOverview(res.result);
		} finally {
			if (reqId === infoOverviewReqRef.current) setInfoOverviewLoading(false);
		}
	}, []);

	const openServerInfo = (connectionId: string) => {
		setInfoConnectionId(connectionId);
		setInfoOpen(true);
		void loadInfoOverview(connectionId);
	};

	const openConnModal = (conn?: RedisTool.Connection) => {
		setEditingConn(conn || null);
		connForm.setFieldsValue(conn ? {
			name: conn.name,
			host: conn.host,
			port: conn.port,
			username: "",
			tls: conn.tls,
			password: "",
			keyDelimiter: conn.keyDelimiter ?? ":"
		} : {
			name: "",
			host: "127.0.0.1",
			port: 6379,
			username: "",
			tls: false,
			keyDelimiter: ":"
		});
		setConnModalOpen(true);
	};

	const activateSavedConnection = (item?: RedisTool.Connection) => {
		setStale(false);
		setActiveId(item?.id ?? "");
		setSelectedDb(item ? selectedDbPreferences[item.id] ?? item.db ?? 0 : 0);
		if (item) void loadOverview(item.id);
	};

	const saveConnection = async () => {
		const values = await connForm.validateFields();
		const payload: RedisTool.ConnectionInput = {...values};
		if ((payload.keyDelimiter ?? ":").trim() === ":") {
			delete payload.keyDelimiter;
		} else {
			payload.keyDelimiter = payload.keyDelimiter!.trim();
		}
		const res = editingConn
			? await redis.updateConnection(editingConn.id, payload)
			: await redis.createConnection(payload);
		if (res.code === 200) {
			message.success("已保存");
			setConnModalOpen(false);
			const list = await refreshConnections();
			const saved = list?.find(item => item.id === res.result?.id);
			if (saved && !stale && saved.id !== activeId) activateSavedConnection(saved);
		} else message.error(res.message);
	};

	const testConnForm = async () => {
		const values = await connForm.validateFields();
		const res = editingConn
			? await redis.testConnection(editingConn.id)
			: await redis.testEphemeralConnection(values);
		if (res.code === 200) message.success("连接成功");
		else message.error(res.message);
	};

	const removeConnection = async (id: string) => {
		const res = await redis.deleteConnection(id);
		if (res.code === 200) {
			message.success("已删除");
			const list = await refreshConnections();
			if (list && id === activeId && !stale) activateSavedConnection(list[0]);
		} else message.error(res.message);
	};

	const loadKeysMemory = useCallback(async (scope: string, keys: string[], epoch: number) => {
		if (keys.length === 0) return;
		for (const chunk of chunkKeys(keys, 50)) {
			if (epoch !== memoryEpochRef.current) return;
			if (activeConnectionScopeRef.current !== scope) return;
			const res = await redis.getKeysMemory(scope, {keys: chunk});
			if (epoch !== memoryEpochRef.current) return;
			if (activeConnectionScopeRef.current !== scope) return;
			if (res.code !== 200 || !res.result) {
				message.warning("无法获取 Key 体积");
				setMemoryByKey((prev) => {
					if (epoch !== memoryEpochRef.current) return prev;
					const next = {...prev};
					for (const key of chunk) next[key] = null;
					return next;
				});
				continue;
			}
			const items = res.result.items;
			setMemoryByKey((prev) => {
				if (epoch !== memoryEpochRef.current) return prev;
				const next = {...prev};
				for (const item of items) {
					next[item.key] = item.bytes;
				}
				return next;
			});
		}
	}, []);

	const fetchTreePage = useCallback(async (opts: {
		prefixPath: string[];
		cursor?: string;
		append?: boolean;
		parentNodeKey?: string | null;
		filterOverride?: string;
	}) => {
		if (!activeId || activeConnectionScopeRef.current !== activeConnectionScope) return;
		const epoch = memoryEpochRef.current;
		const scope = activeConnectionScope;
		const isRoot = !opts.parentNodeKey;
		if (isRoot) setTreeLoading(true);

		const res = await redis.scanKeyTree(scope, {
			filterPattern: opts.filterOverride ?? filterInput,
			prefixPath: opts.prefixPath,
			cursor: opts.cursor ?? "0",
			pageSize: 100
		});

		if (epoch !== memoryEpochRef.current || scope !== activeConnectionScopeRef.current) return;
		if (isRoot) setTreeLoading(false);
		if (res.code !== 200 || !res.result) {
			message.error(res.message);
			return;
		}

		const loadMoreKey = isRoot
			? rootLoadMoreKey()
			: `${LOAD_MORE_KEY_PREFIX}${opts.parentNodeKey}`;

		let newChildren = scanNodesToDataNodes(res.result.nodes, opts.prefixPath, {
			hasMore: res.result.hasMore,
			loadMoreKey: res.result.hasMore ? loadMoreKey : undefined
		});
		const meta: TreeMeta = {cursor: res.result.cursor, hasMore: res.result.hasMore};

		if (isRoot) {
			if (opts.append) {
				setTreeData((prev) => {
					const next = mergeAppendTreeChildren(prev, newChildren, loadMoreKey);
					treeDataRef.current = next;
					return next;
				});
			} else {
				treeDataRef.current = newChildren;
				setTreeData(newChildren);
			}
			setRootMeta(meta);
		} else {
			setTreeData((prev) => {
				const next = updateNodeChildren(
					prev,
					opts.parentNodeKey!,
					newChildren,
					!!opts.append,
					loadMoreKey
				);
				treeDataRef.current = next;
				return next;
			});
			treeMetaRef.current.set(opts.parentNodeKey!, meta);
		}

		void loadKeysMemory(
			scope,
			leafKeysNeedingMemory(newChildren),
			epoch
		);
	}, [activeId, activeConnectionScope, filterInput, loadKeysMemory]);

	const reloadRootTree = useCallback((filterOverride?: string) => {
		treeMetaRef.current.clear();
		memoryEpochRef.current += 1;
		setExpandedKeys([]);
		setCheckedKeys([]);
		setMemoryByKey({});
		void fetchTreePage({
			prefixPath: [],
			cursor: "0",
			append: false,
			parentNodeKey: null,
			filterOverride
		});
	}, [fetchTreePage]);

	const collapseAllFolders = useCallback(() => {
		setExpandedKeys([]);
	}, []);

	const loadFolderChildren = useCallback(
		async (nodeKey: string, append = false, cursor = "0") => {
			const parsed = parseFolderNodeKey(nodeKey);
			if (!parsed) return;
			const prefixPath = [...parsed.prefixPath, parsed.name];
			await fetchTreePage({
				prefixPath,
				cursor,
				append,
				parentNodeKey: nodeKey
			});
		},
		[fetchTreePage]
	);

	const reloadFolderChildren = useCallback(
		async (nodeKey: string) => {
			setRefreshingFolderKey(nodeKey);
			try {
				const descendantKeys = getExpandedDescendantFolderKeys(nodeKey, expandedKeys);
				for (const k of [...treeMetaRef.current.keys()]) {
					if (k === nodeKey || isDescendantFolderNodeKey(nodeKey, k)) {
						treeMetaRef.current.delete(k);
					}
				}

				await loadFolderChildren(nodeKey, false, "0");

				// 按深度从浅到深依次刷新；勿用「是否已在树中」过滤——深层文件夹要等父层加载后才出现
				let pending = [...descendantKeys];
				while (pending.length > 0) {
					const inTree = collectFolderKeysInTree(treeDataRef.current);
					const batch = pending.filter((k) => inTree.has(k));
					const deferred = pending.filter((k) => !inTree.has(k));
					for (const childKey of batch) {
						await loadFolderChildren(childKey, false, "0");
					}
					if (deferred.length === 0) break;
					if (deferred.length === pending.length) break;
					pending = deferred;
				}

				setExpandedKeys((prev) =>
					pruneExpandedKeysAfterSubtreeReload(prev, treeDataRef.current, nodeKey)
				);
			} finally {
				setRefreshingFolderKey(null);
			}
		},
		[loadFolderChildren, expandedKeys]
	);

	const deleteFolder = useCallback(
		async (nodeKey: string) => {
			const parsed = parseFolderNodeKey(nodeKey);
			if (!parsed || !activeId || activeConnectionScopeRef.current !== activeConnectionScope) return;
			const folderPath = [...parsed.prefixPath, parsed.name];
			const delimiter = connections.find((c) => c.id === activeId)?.keyDelimiter ?? ":";

			setDeletingFolderKey(nodeKey);
			try {
				const res = await redis.deleteKeysByFolder(activeConnectionScope, {
					prefixPath: folderPath,
					filterPattern: filterInput
				});
				if (activeConnectionScopeRef.current !== activeConnectionScope) return;
				if (res.code !== 200) {
					message.error(res.message);
					return;
				}

				const deleted = res.result?.deleted ?? 0;
				if (deleted > 0) void loadOverview(activeId);
				message.success(deleted > 0 ? `已删除 ${deleted} 个 Key` : "文件夹下无匹配 Key");

				if (selectedKey && keyIsUnderFolder(selectedKey, folderPath, delimiter)) {
					setSelectedKey("");
					setKeyDetail(null);
					setKeyExpired(false);
				}

				setExpandedKeys((prev) =>
					prev.filter((k) => {
						const s = String(k);
						return s !== nodeKey && !isDescendantFolderNodeKey(nodeKey, s);
					})
				);

				for (const k of [...treeMetaRef.current.keys()]) {
					if (k === nodeKey || isDescendantFolderNodeKey(nodeKey, k)) {
						treeMetaRef.current.delete(k);
					}
				}

				if (parsed.prefixPath.length === 0) {
					reloadRootTree();
				} else {
					const parentName = parsed.prefixPath[parsed.prefixPath.length - 1];
					const parentKey = folderNodeKey(
						parsed.prefixPath.slice(0, -1),
						parentName
					);
					await reloadFolderChildren(parentKey);
				}
			} finally {
				setDeletingFolderKey(null);
			}
		},
		[
			activeId,
			connections,
			filterInput,
			selectedKey,
			reloadRootTree,
			reloadFolderChildren,
			loadOverview,
		]
	);

	const displayTreeData = useMemo(
		() =>
			decorateTreeTitles(treeData, {
				refreshingFolderKey,
				deletingFolderKey,
				memoryByKey,
				onRefreshFolder: (nodeKey) => void reloadFolderChildren(nodeKey),
				onDeleteFolder: (nodeKey) => void deleteFolder(nodeKey)
			}),
		[treeData, refreshingFolderKey, deletingFolderKey, memoryByKey, reloadFolderChildren, deleteFolder]
	);

	const checkedRedisKeys = useMemo(
		() => collectLeafRedisKeysFromChecked(checkedKeys),
		[checkedKeys]
	);

	useEffect(() => {
		if (loading || stale) return;
		detailRequest.current++;
		setDetailLoading(false);
		setValueRefreshing(false);
		setSelectedKey("");
		setKeyDetail(null);
		setKeyExpired(false);
		treeDataRef.current = [];
		treeMetaRef.current.clear();
		setTreeData([]);
		setRootMeta({cursor: "0", hasMore: false});
		setExpandedKeys([]);
		if (!activeId) {
			setTreeLoading(false);
			setCheckedKeys([]);
			setMemoryByKey({});
			memoryEpochRef.current++;
			return;
		}
		if (!filterLocked) {
			setFilterInput("");
			persistFilterPreference({locked: false, value: ""});
		}
		reloadRootTree(filterLocked ? filterInputRef.current : "");
		// eslint-disable-next-line react-hooks/exhaustive-deps -- 仅连接或数据库切换后自动加载
	}, [activeId, selectedDb, loading, stale]);

	const resolveTtlForSave = useCallback((): number | undefined => {
		if (ttlEdit === null || ttlEdit < 0) return undefined;
		return Math.floor(ttlEdit);
	}, [ttlEdit]);

	const recreateKey = useCallback(async (value: unknown, ttl?: number) => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey || !keyDetail) return false;
		let success = false;
		const res = await redis.createKey(activeConnectionScope, {
			key: selectedKey,
			type: keyDetail.type,
			value,
			ttl
		});
		if (activeConnectionScopeRef.current !== activeConnectionScope) return false;
		if (res.code === 200) {
			setKeyExpired(false);
			message.success("Key 已重新创建");
			void loadOverview(activeId);
			success = true;
		} else message.error(res.message);
		return success;
	}, [activeId, activeConnectionScope, selectedKey, keyDetail, loadOverview]);

	const refreshTtlOnly = useCallback(async () => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey || keyExpired) return;
		const request = detailRequest.current;
		const res = await redis.getKeyTtl(activeConnectionScope, selectedKey);
		if (request !== detailRequest.current || activeConnectionScope !== activeConnectionScopeRef.current) return;
		if (res.code !== 200 || !res.result) return;
		if (!res.result.exists) {
			setKeyExpired(true);
			return;
		}
		const ttl = res.result.ttl;
		setKeyDetail((prev) => (prev && prev.key === selectedKey ? {...prev, ttl} : prev));
	}, [activeId, activeConnectionScope, selectedKey, keyExpired]);

	const loadDetail = useCallback(async (key: string) => {
		if (!activeId) return;
		setSelectedKey(key);
		setKeyDetail(null);
		setKeyExpired(false);
		setValueRefreshing(false);
		setDetailLoading(true);
		const request = ++detailRequest.current;
		try {
			const res = await redis.getKeyDetail(activeConnectionScope, key);
			if (request !== detailRequest.current || activeConnectionScope !== activeConnectionScopeRef.current) return;
			if (res.code === 200 && res.result) {
				setKeyDetail(res.result);
				setTtlEdit(null);
			} else if (res.code === 404) {
				setKeyExpired(true);
			} else {
				message.error(res.message);
			}
		} finally {
			if (request === detailRequest.current) setDetailLoading(false);
		}
	}, [activeId, activeConnectionScope]);

	const refreshValue = useCallback(async () => {
		const key = keyDetail?.key ?? selectedKey;
		if (!activeId || !key) return;
		setValueRefreshing(true);
		const request = ++detailRequest.current;
		try {
			const res = await redis.getKeyDetail(activeConnectionScope, key);
			if (request !== detailRequest.current || activeConnectionScope !== activeConnectionScopeRef.current) return;
			if (res.code === 200 && res.result) {
				setKeyExpired(false);
				setKeyDetail(res.result);
				setTtlEdit(null);
				setValueRefreshKey((k) => k + 1);
				message.success("值已刷新");
			} else if (res.code === 404) {
				setKeyExpired(true);
				message.warning("Key 已过期，预览为过期前数据");
			} else {
				message.error(res.message);
			}
		} finally {
			if (request === detailRequest.current) setValueRefreshing(false);
		}
	}, [activeId, activeConnectionScope, selectedKey, keyDetail?.key]);

	useEffect(() => {
		if (stale || !keepAliveActive || !activeId || !selectedKey || !keyDetail || keyExpired) return;
		if (keyDetail.ttl <= 0) return;

		void refreshTtlOnly();
		const timer = setInterval(() => void refreshTtlOnly(), 5000);
		return () => clearInterval(timer);
	}, [stale, keepAliveActive, activeId, selectedKey, keyDetail?.key, keyDetail?.ttl, keyExpired, refreshTtlOnly]);

	const saveTtl = async () => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey || !keyDetail) return;
		const ttl = resolveTtlForSave();
		if (keyExpired) {
			if (await recreateKey(getDetailValue(keyDetail), ttl)) {
				setTtlEdit(null);
				await refreshTtlOnly();
			}
			return;
		}
		const res = await redis.updateKeyTtl(activeConnectionScope, {key: selectedKey, ttl: ttl ?? 0});
		if (activeConnectionScopeRef.current !== activeConnectionScope) return;
		if (res.code === 200) {
			message.success(ttl !== undefined ? "TTL 已更新" : "已设为永不过期");
			setTtlEdit(null);
			await refreshTtlOnly();
		} else message.error(res.message);
	};

	const createKey = async () => {
		const values = await keyForm.validateFields();
		if (!activeId || activeConnectionScopeRef.current !== activeConnectionScope) return;
		let parsed: unknown = values.value;
		if (values.type === "hash" || values.type === "set" || values.type === "list" || values.type === "zset") {
			try {
				parsed = JSON.parse(values.value || (values.type === "hash" ? "{}" : "[]"));
			} catch {
				message.error("初始值必须是合法 JSON");
				return;
			}
		}
		const res = await redis.createKey(activeConnectionScope, {
			key: values.key,
			type: values.type,
			value: parsed,
			ttl: values.ttl
		});
		if (activeConnectionScopeRef.current !== activeConnectionScope) return;
		if (res.code === 200) {
			message.success("Key 已创建");
			void loadOverview(activeId);
			setKeyModalOpen(false);
			keyForm.resetFields();
			reloadRootTree();
		} else message.error(res.message);
	};

	const deleteCurrentKey = async () => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey) return;
		const res = await redis.deleteKey(activeConnectionScope, selectedKey);
		if (activeConnectionScopeRef.current !== activeConnectionScope) return;
		if (res.code === 200) {
			message.success("已删除");
			void loadOverview(activeId);
			setSelectedKey("");
			setKeyDetail(null);
			setKeyExpired(false);
			reloadRootTree();
		} else message.error(res.message);
	};

	const deleteCheckedLeaves = useCallback(async () => {
		const keys = collectLeafRedisKeysFromChecked(checkedKeys);
		if (!activeId || activeConnectionScopeRef.current !== activeConnectionScope || keys.length === 0) return;
		const res = await redis.runBatch({
			targets: [{connectionId: activeId, db: selectedDb}],
			deletes: keys,
			writes: []
		});
		if (activeConnectionScopeRef.current !== activeConnectionScope) return;
		if (res.code !== 200) {
			message.error(res.message);
			return;
		}
		const target = res.result?.results?.[0];
		const deleted = target?.deleted ?? [];
		const errors = target?.errors ?? [];
		if (errors.length > 0) {
			const joined = errors.map((e) => e.message).filter(Boolean).join("；");
			message.error(joined || errors[0]?.message || res.message);
		}
		if (deleted.length === 0) return;
		setTreeData((prev) => {
			const next = removeLeafKeysFromTree(prev, deleted);
			treeDataRef.current = next;
			return next;
		});
		setCheckedKeys([]);
		setMemoryByKey((prev) => {
			const next = {...prev};
			for (const key of deleted) delete next[key];
			return next;
		});
		if (selectedKey && deleted.includes(selectedKey)) {
			setSelectedKey("");
			setKeyDetail(null);
			setKeyExpired(false);
		}
		void loadOverview(activeId);
		if (errors.length === 0) {
			message.success(`已删除 ${deleted.length} 个 Key`);
		}
	}, [activeId, selectedDb, checkedKeys, selectedKey, loadOverview]);

	const handleBatchDrawerDone = useCallback((payload: {
		results?: RedisTool.RedisBatchTargetResult[];
		forceResults?: RedisTool.RedisBatchForceResult["results"];
	}) => {
		if (!activeId || activeConnectionScopeRef.current !== activeConnectionScope) return;
		const matchedResults = (payload.results ?? []).filter(
			(row) => row.connectionId === activeId && row.db === selectedDb
		);
		const matchedForce = (payload.forceResults ?? []).filter(
			(row) => row.connectionId === activeId && row.db === selectedDb
		);
		if (matchedResults.length === 0 && matchedForce.length === 0) return;
		const deleted = matchedResults.flatMap((row) => row.deleted);
		const written = [
			...matchedResults.flatMap((row) => row.written),
			...matchedForce.filter((row) => row.ok).map((row) => row.key)
		];
		if (deleted.length > 0) {
			setTreeData((prev) => {
				const next = removeLeafKeysFromTree(prev, deleted);
				treeDataRef.current = next;
				return next;
			});
			setCheckedKeys((prev) =>
				prev.filter((k) => {
					const s = String(k);
					return !isLeafTreeKey(s) || !deleted.includes(redisKeyFromLeafNodeKey(s));
				})
			);
			setMemoryByKey((prev) => {
				const next = {...prev};
				for (const key of deleted) delete next[key];
				return next;
			});
		}
		if (selectedKey && (deleted.includes(selectedKey) || written.includes(selectedKey))) {
			setSelectedKey("");
			setKeyDetail(null);
			setKeyExpired(false);
		}
		void loadOverview(activeId);
	}, [activeId, selectedDb, selectedKey, loadOverview]);

	const saveString = async (value: string) => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey || !keyDetail) return;
		if (keyExpired) {
			await recreateKey(value, resolveTtlForSave());
			return;
		}
		const res = await redis.updateKey(activeConnectionScope, {key: selectedKey, value});
		if (activeConnectionScopeRef.current !== activeConnectionScope) return;
		if (res.code === 200) {
			message.success("已保存");
			if (keyDetail.type === "string") {
				setKeyDetail({...keyDetail, value});
			}
		} else message.error(res.message);
	};

	if (loading) {
		return <Flex justify="center" style={{padding: 48}}><Spin size="large" /></Flex>;
	}

	return (
		<div className="redis-page">
			{stale && <Alert type="warning" showIcon title="连接已变更，已暂停 Key 操作。请在左侧重新选择 DB，重新选择将丢弃当前未保存的编辑。" />}
			<Flex gap={12} className="redis-page-body">
				<RedisConnections connections={connections} activeId={stale ? "" : activeId} selectedDb={selectedDb}
					preferences={selectedDbPreferences} entries={entries} busy={dbSaving || refreshing}
					refreshing={refreshing} loadOverview={loadOverview} onSelect={selectDb}
					onInfo={openServerInfo} onEdit={openConnModal} onDelete={removeConnection}
					onBatch={() => setBatchOpen(true)} onRefresh={ids => void refreshConnections(ids)} />

				<div className="redis-key-workspace" inert={stale}>
				{/* 中栏：Keys */}
				<Card
					title="Keys"
					size="small"
					className="redis-panel-card redis-keys-card"
					styles={{body: {display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden"}}}
				>
					<Flex gap={8} align="center" style={{marginBottom: 8}}>
						<Text type="secondary">DB</Text>
						<Select
							options={buildDbSelectOptions(overview ?? {databases: null, keyspace: [], keyspaceAvailable: false}, selectedDb)}
							value={selectedDb}
							disabled={!activeId || dbSaving || refreshing}
							onChange={db => void selectDb(activeId, db)}
							style={{minWidth: 128}}
						/>
						<Input
							allowClear
							placeholder="过滤 key，留空显示全部"
							value={filterInput}
							onChange={(e) => {
								const value = e.target.value;
								setFilterInput(value);
								persistFilterPreference({locked: filterLocked, value});
							}}
							onClear={() => {
								setFilterInput("");
								persistFilterPreference({locked: filterLocked, value: ""});
								reloadRootTree("");
							}}
							onPressEnter={() => reloadRootTree()}
							suffix={
								<Button
									type="text"
									size="small"
									icon={filterLocked ? <LockFilled /> : <UnlockOutlined />}
									title={filterLocked ? "解锁搜索值" : "锁定搜索值"}
									aria-label={filterLocked ? "解锁搜索值" : "锁定搜索值"}
									onClick={() => {
									const locked = !filterLocked;
									setFilterLocked(locked);
									persistFilterPreference({locked, value: filterInputRef.current});
								}}
								/>
							}
							style={{flex: 1}}
						/>
						<Button icon={<ReloadOutlined />} loading={treeLoading} onClick={() => {
							if (activeId && (!overview || overview.keyspaceAvailable === false)) void loadOverview(activeId);
							reloadRootTree();
						}} />
					</Flex>
					<Flex gap={8} style={{marginBottom: 8}}>
						<Button
							type="primary" disabled={!activeId}
							style={{flex: 1}}
							onClick={() => {
								keyForm.resetFields();
								keyForm.setFieldsValue({type: "string", value: ""});
								setKeyModalOpen(true);
							}}
						>
							新建 Key
						</Button>
						<Popconfirm
							title={`删除选中的 ${checkedRedisKeys.length} 个 Key？`}
							description="此操作不可恢复"
							okText="删除"
							okButtonProps={{danger: true}}
							disabled={checkedRedisKeys.length === 0}
							onConfirm={() => void deleteCheckedLeaves()}
						>
							<Button danger disabled={checkedRedisKeys.length === 0}>
								删除选中 ({checkedRedisKeys.length})
							</Button>
						</Popconfirm>
						<Button
							disabled={checkedKeys.length === 0}
							onClick={() => setCheckedKeys([])}
						>
							取消勾选
						</Button>
						<ActionButton action="collapse" label="全部收起" onClick={collapseAllFolders} />
					</Flex>
					<div className="redis-panel-scroll redis-keys-scroll">
						{treeData.length === 0 && !treeLoading && (
							<Text type="secondary">{activeId ? "无匹配 Key，可调整过滤条件" : "请展开连接并选择 DB"}</Text>
						)}
						<Tree
							className="redis-keys-tree"
							treeData={displayTreeData}
							blockNode
							checkable
							checkedKeys={checkedKeys}
							onCheck={(checked, info) => {
								const nodeKey = String(info.node.key);
								if (info.checked && parseFolderNodeKey(nodeKey)) {
									const loaded = collectLoadedDescendantLeafKeys(treeDataRef.current, nodeKey);
									if (loaded.length === 0) {
										message.info("文件夹下还没有加载出 Key，请先展开后再勾选");
										return;
									}
								}
								setCheckedKeys(checkedKeysFromTreeEvent(checked, info));
							}}
							expandedKeys={expandedKeys}
							onExpand={(keys, info) => {
								setExpandedKeys(keys);
								if (!info.expanded) return;
								const nodeKey = String(info.node.key);
								if (!parseFolderNodeKey(nodeKey)) return;
								const hasLoadedChildren = (info.node.children ?? []).some((child) => {
									const k = String(child.key);
									return k.startsWith("folder:") || k.startsWith("leaf:");
								});
								if (!hasLoadedChildren) {
									void loadFolderChildren(nodeKey);
								}
							}}
							selectedKeys={selectedKey ? [`leaf:${selectedKey}`] : []}
							loadData={async (node) => {
								const nodeKey = String(node.key);
								if (!parseFolderNodeKey(nodeKey)) return;
								const hasLoadedChildren = (node.children ?? []).some((child) => {
									const k = String(child.key);
									return k.startsWith("folder:") || k.startsWith("leaf:");
								});
								if (hasLoadedChildren) return;
								await loadFolderChildren(nodeKey);
							}}
							onSelect={(_, info) => {
								const nodeKey = String(info.node.key);
								if (nodeKey.startsWith(LOAD_MORE_KEY_PREFIX)) {
									const parentKey = nodeKey.slice(LOAD_MORE_KEY_PREFIX.length);
									const isRoot = parentKey === "root";
									const meta = isRoot ? rootMeta : treeMetaRef.current.get(parentKey);
									if (!meta?.hasMore) return;
									const parsed = isRoot ? null : parseFolderNodeKey(parentKey);
									const prefixPath = isRoot
										? []
										: [...parsed!.prefixPath, parsed!.name];
									void fetchTreePage({
										prefixPath,
										cursor: meta.cursor,
										append: true,
										parentNodeKey: isRoot ? null : parentKey
									});
									return;
								}
								if (nodeKey.startsWith("leaf:")) {
									void loadDetail(nodeKey.slice(5));
								}
							}}
						/>
						{treeLoading && (
							<Flex justify="center" style={{padding: 8}}>
								<Spin size="small" />
							</Flex>
						)}
					</div>
				</Card>

				{/* 右栏：值编辑 */}
				<Card
					title={selectedKey || "值编辑"}
					size="small"
					className="redis-panel-card flex-1"
					styles={{body: {display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden"}}}
					extra={selectedKey && (
						<Popconfirm title={`删除 ${selectedKey}?`} onConfirm={deleteCurrentKey}>
							<Button danger size="small">删除 Key</Button>
						</Popconfirm>
					)}
				>
					{!activeId && <Text type="secondary">请选择连接</Text>}
					{activeId && !selectedKey && <Text type="secondary">请选择 Key</Text>}
					{detailLoading && <Spin />}
					{keyDetail && !detailLoading && (
						<div
							className={
								keyDetail.type === "hash" || keyDetail.type === "zset"
									? "redis-key-detail redis-key-detail--fill"
									: "redis-key-detail"
							}
						>
							<div className="redis-key-detail__meta">
								<Space orientation="vertical" style={{width: "100%"}} size="middle">
									{keyExpired && (
										<Alert
											type="warning"
											showIcon
											message="Key 已过期"
											description="Redis 中该 Key 已被删除，当前为过期前预览。更新 TTL 或保存将按预览数据重新创建；TTL 留空表示永不过期。"
											action={
												keyDetail.type !== "string" ? (
													<Button
														size="small"
														type="primary"
														onClick={() => recreateKey(getDetailValue(keyDetail), resolveTtlForSave())}
													>
														按预览重建 Key
													</Button>
												) : undefined
											}
										/>
									)}
									<Space wrap>
										<Tag color="blue">{keyDetail.type}</Tag>
										{keyExpired && <Tag color="error">已过期</Tag>}
										{!keyExpired && keyDetail.ttl > 0 && (
											<Tag color="orange">剩余 {keyDetail.ttl}s</Tag>
										)}
										{!keyExpired && keyDetail.ttl === -1 && <Tag>永不过期</Tag>}
										<Text type="secondary">设置 TTL (秒):</Text>
										<InputNumber
											min={0}
											value={ttlEdit !== null && ttlEdit >= 0 ? ttlEdit : undefined}
											placeholder="留空=永不过期"
											onChange={(v) => setTtlEdit(v == null ? null : v)}
											style={{width: 140}}
										/>
										<Button size="small" onClick={saveTtl}>更新 TTL</Button>
										<Button
											size="small"
											icon={<ReloadOutlined />}
											loading={valueRefreshing}
											onClick={() => void refreshValue()}
										>
											刷新值
										</Button>
									</Space>
								</Space>
							</div>
							<div className="redis-key-detail__scroll">
								<div className="redis-key-detail__body">
									{keyDetail.type === "string" && (
										<StringEditor
											key={
												keyExpired
													? `${keyDetail.key}-expired-${valueRefreshKey}`
													: `${keyDetail.key}-${keyDetail.value.length}-${valueRefreshKey}`
											}
											value={keyDetail.value}
											encoding={keyDetail.encoding}
											onSave={saveString}
										/>
									)}
									{keyDetail.type === "hash" && (
										<HashEditor
											key={`${keyDetail.key}-${valueRefreshKey}`}
											connectionId={activeConnectionScope}
											redisKey={keyDetail.key}
											value={keyDetail.value}
											readOnly={keyExpired}
											onRefresh={refreshValue}
										/>
									)}
									{keyDetail.type === "list" && (
										<ListEditor
											key={`${keyDetail.key}-${valueRefreshKey}`}
											connectionId={activeConnectionScope}
											redisKey={keyDetail.key}
											value={keyDetail.value}
											readOnly={keyExpired}
											onRefresh={refreshValue}
										/>
									)}
									{keyDetail.type === "set" && (
										<SetEditor
											key={`${keyDetail.key}-${valueRefreshKey}`}
											connectionId={activeConnectionScope}
											redisKey={keyDetail.key}
											value={keyDetail.value}
											readOnly={keyExpired}
											onRefresh={refreshValue}
										/>
									)}
									{keyDetail.type === "zset" && (
										<ZSetEditor
											key={`${keyDetail.key}-${valueRefreshKey}`}
											connectionId={activeConnectionScope}
											redisKey={keyDetail.key}
											value={keyDetail.value}
											readOnly={keyExpired}
											onRefresh={refreshValue}
										/>
									)}
								</div>
							</div>
						</div>
					)}
				</Card>
				</div>
			</Flex>

			<RedisServerInfoDrawer
				open={infoOpen}
				onClose={() => setInfoOpen(false)}
				overview={infoOverview}
				loading={infoOverviewLoading}
				connectionName={connections.find((c) => c.id === infoConnectionId)?.name}
				onRefresh={() => {
					if (!infoConnectionId) return;
					void loadInfoOverview(infoConnectionId);
				}}
			/>

			<RedisBatchDrawer key={batchVersion}
				open={batchOpen}
				onClose={() => setBatchOpen(false)}
				connections={connections}
				selectedDbPreferences={selectedDbPreferences}
				checkedKeys={stale ? [] : checkedKeys}
				defaultConnectionId={stale ? "" : activeId}
				onDone={handleBatchDrawerDone}
			/>


			<Modal title={editingConn ? "编辑连接" : "新建连接"} open={connModalOpen} onCancel={() => setConnModalOpen(false)}
				footer={[
					<Button key="test" onClick={testConnForm}>测试连接</Button>,
					<Button key="cancel" onClick={() => setConnModalOpen(false)}>取消</Button>,
					<Button key="ok" type="primary" onClick={saveConnection}>保存</Button>
				]}>
				<Form form={connForm} layout="vertical">
					<Form.Item name="name" label="名称" rules={[{required: true}]}><Input /></Form.Item>
					<Form.Item name="host" label="Host" rules={[{required: true}]}><Input /></Form.Item>
					<Form.Item name="port" label="Port" rules={[{required: true}]}><InputNumber style={{width: "100%"}} /></Form.Item>
					<Form.Item name="username" label="Username" extra={editingConn ? "留空则不修改" : undefined}><Input /></Form.Item>
					<Form.Item name="password" label="Password" extra={editingConn ? "留空则不修改" : undefined}><Input.Password /></Form.Item>
					<Form.Item name="tls" label="TLS" valuePropName="checked"><Switch /></Form.Item>
					<Form.Item
						name="keyDelimiter"
						label="Key 分隔符"
						rules={[
							{required: true},
							{max: 4, message: "最多 4 个字符"},
							{whitespace: true, message: "不能为空"}
						]}
						extra="树形浏览分组用，默认 : ；仅非默认值会保存"
					>
						<Input placeholder=":" maxLength={4} />
					</Form.Item>
				</Form>
			</Modal>

			<Modal title="新建 Key" open={keyModalOpen} onOk={createKey} onCancel={() => setKeyModalOpen(false)}>
				<Form form={keyForm} layout="vertical">
					<Form.Item name="key" label="Key" rules={[{required: true}]}><Input /></Form.Item>
					<Form.Item name="type" label="类型" rules={[{required: true}]}>
						<Select options={[
							{value: "string", label: "string"},
							{value: "hash", label: "hash"},
							{value: "list", label: "list"},
							{value: "set", label: "set"},
							{value: "zset", label: "zset"}
						]} />
					</Form.Item>
					<Form.Item name="value" label="初始值 (string 为文本，其他为 JSON)"><Input.TextArea rows={4} /></Form.Item>
					<Form.Item name="ttl" label="TTL (秒)"><InputNumber min={0} style={{width: "100%"}} /></Form.Item>
				</Form>
			</Modal>
		</div>
	);
}
