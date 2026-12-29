import {calibrateAfter, remaining, reserveKeys} from "../utils/redisClock.ts";
import {visiblePoll} from "../utils/visiblePoll.ts";

import {redisCollection} from "../utils/redisPrecision.ts";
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
import RedisDeleteModal from "../components/redis/RedisDeleteModal.tsx";
import {emptySelection, isRedisKeySelected, selectionChecks, toggleSelection, type RedisSelection} from "../utils/redisSelection.ts";
import preferences from "../http/redisPreferences.ts";
import TruncatedTextPopover from "../components/TruncatedTextPopover.tsx";
import {
	LOAD_MORE_KEY_PREFIX,
	collectFolderKeysInTree,
	getExpandedDescendantFolderKeys,
	isDescendantFolderNodeKey,
	isLeafTreeKey,
	pruneExpandedKeysAfterSubtreeReload,
	mergeAppendTreeChildren,
	parseFolderNodeKey,
	redisKeyFromLeafNodeKey,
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
import {createScanQueue} from "../utils/redisScanQueue.ts";
import {RedisDbPicker} from "../components/redis/RedisDbPicker.tsx";
import {redisDbSelections} from "../utils/redisOverview.ts";
import {chunkKeys, formatMemoryBytes, formatRedisTtl} from "../utils/redisMetaFormat.ts";

const {Text} = Typography;

type TreeMeta = {cursor: string; hasMore: boolean};

// Keep one-second updates isolated from the tree and value editor.
function TtlBadge({ttl, start, active, refresh}: {ttl:number; start:number; active:boolean; refresh:()=>Promise<void>}) {
	const [left, setLeft] = useState(ttl);
	useEffect(() => {
		if (!active) return;
		let check = start + calibrateAfter(ttl) * 1000;
		const resume = () => { if (!document.hidden) check = 0; };
		document.addEventListener("visibilitychange", resume);
		const stop = visiblePoll(async () => {
			const now = performance.now();
			const value = remaining(ttl, start, now);
			setLeft(value);
			if (now >= check) {
				check = now + Math.max(5, calibrateAfter(value)) * 1000;
				await refresh();
			}
		}, 1000);
		return () => {
			stop();
			document.removeEventListener("visibilitychange", resume);
		};
	}, [ttl, start, active, refresh]);
	return <Tag color="orange">{left > 0 ? "剩余 " + left + "s" : "确认过期中"}</Tag>;
}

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

function RedisFolderTitle({
	name,
	nodeKey,
	loading,
	onRefresh,
	onDelete
}: {
	name: string;
	nodeKey: string;
	loading: boolean;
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
				<Button
					type="text"
					size="small"
					danger
					className="redis-folder-title__btn"
					icon={<DeleteOutlined />}
					title="删除文件夹"
					aria-label={`删除文件夹 ${name}`}
					onClick={(e) => {
						e.stopPropagation();
						onDelete(nodeKey);
					}}
				/>
			</Space>
		</Flex>
	);
}

function decorateTreeTitles(
	nodes: DataNode[],
	opts: {
		refreshingFolderKey: string | null;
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

type DbTarget = {db: number; scope: string; selection: RedisSelection};

function RedisDbTree({activeConnectionScope, db, multi, appliedFilter, delimiter, collapse, selection, selectedKey,
	onCheck, requestDelete, loadDetail, schedule}: {
	activeConnectionScope: string;
	db: number;
	multi: boolean;
	appliedFilter: string;
	delimiter: string;
	collapse: number;
	selection: RedisSelection;
	selectedKey: string;
	onCheck: (next: RedisSelection) => void;
	requestDelete: (rules: RedisSelection) => void;
	loadDetail: (key: string) => void;
	schedule: ReturnType<typeof createScanQueue>;
}) {
	const activeConnectionScopeRef = useRef(activeConnectionScope);
	const [error, setError] = useState("");
	const [treeData, setTreeData] = useState<DataNode[]>([]);
	const [expandedKeys, setExpandedKeys] = useState<Key[]>([]);
	const [rootMeta, setRootMeta] = useState<TreeMeta>({cursor: "0", hasMore: false});
	const [treeLoading, setTreeLoading] = useState(true);
	const [refreshingFolderKey, setRefreshingFolderKey] = useState<string | null>(null);
	const treeMetaRef = useRef<Map<string, TreeMeta>>(new Map());
	const treeDataRef = useRef<DataNode[]>([]);
	const checks = useMemo(() => selectionChecks(selection, treeData, delimiter), [selection, treeData, delimiter]);
	const [memoryByKey, setMemoryByKey] = useState<Record<string, number | null>>({});
	const memoryEpochRef = useRef(0);
	const probing = useRef(new Set<string>());
	const loadKeysMemory = useCallback(async (scope: string, keys: string[], epoch: number) => {
		if (keys.length === 0) return;
		const pending = probing.current;
		for (const group of chunkKeys(keys, 50)) {
			if (epoch !== memoryEpochRef.current) return;
			if (activeConnectionScopeRef.current !== scope) return;
			const chunk = reserveKeys(pending, group);
			if (!chunk.length) continue;
			const res = await redis.getKeysMemory(scope, {keys: chunk}).finally(() => {
				for (const key of chunk) pending.delete(key);
			});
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
	}) => {
		if (activeConnectionScopeRef.current !== activeConnectionScope) return;
		const epoch = memoryEpochRef.current;
		const scope = activeConnectionScope;
		const isRoot = !opts.parentNodeKey;
		if (isRoot) {setTreeLoading(true); setError("");}

		const res = await schedule(() => redis.scanKeyTree(scope, {
			filterPattern: appliedFilter,
			prefixPath: opts.prefixPath,
			cursor: opts.cursor ?? "0",
			pageSize: 100
		}), () => epoch === memoryEpochRef.current);
		if (!res) return;

		if (epoch !== memoryEpochRef.current || scope !== activeConnectionScopeRef.current) return;
		if (isRoot) setTreeLoading(false);
		if (res.code !== 200 || !res.result) {
			if (isRoot) setError(res.message || "查询失败");
			else message.error(res.message);
			return;
		}

		const loadMoreKey = isRoot
			? rootLoadMoreKey()
			: `${LOAD_MORE_KEY_PREFIX}${opts.parentNodeKey}`;

		const newChildren = scanNodesToDataNodes(res.result.nodes, opts.prefixPath, {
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
	}, [activeConnectionScope, appliedFilter, loadKeysMemory, schedule]);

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

	const deleteFolder = useCallback((nodeKey: string) => {
		const parsed = parseFolderNodeKey(nodeKey);
		if (!parsed) return;
		requestDelete({folders:[{path:[...parsed.prefixPath, parsed.name], selected:true}], keys:[]});
	}, [requestDelete]);

	const displayTreeData = useMemo(
		() =>
			decorateTreeTitles(treeData, {
				refreshingFolderKey,
				memoryByKey,
				onRefreshFolder: (nodeKey) => void reloadFolderChildren(nodeKey),
				onDeleteFolder: (nodeKey) => void deleteFolder(nodeKey)
			}),
		[treeData, refreshingFolderKey, memoryByKey, reloadFolderChildren, deleteFolder]
	);

	useEffect(() => {
		activeConnectionScopeRef.current = activeConnectionScope;
		void fetchTreePage({prefixPath: []}).catch(reason => {
			setError(reason instanceof Error ? reason.message : "查询失败");
			setTreeLoading(false);
		});
		return () => {
			activeConnectionScopeRef.current = "";
			memoryEpochRef.current++;
			probing.current = new Set();
		};
	}, [activeConnectionScope, fetchTreePage]);

	useEffect(() => {setExpandedKeys([]);}, [collapse]);
	return <div>
		{multi && <Text strong>DB {db}　</Text>}
		{!treeData.length && !treeLoading && !error && <Text type="secondary">无匹配 Key</Text>}
		{error && <Text type="danger">{error}</Text>}
		<Tree
			className="redis-keys-tree"
			treeData={displayTreeData}
			blockNode
			checkable
			checkStrictly
			checkedKeys={checks}
			onCheck={(_, info) => {
				const nodeKey = String(info.node.key);
				onCheck(toggleSelection(selection, nodeKey, info.checked, delimiter));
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
		{treeLoading && <Spin size="small"/>}
	</div>;
}

export default function RedisPage() {
	const keepAliveActive = useKeepAliveActive();
	const [loading, setLoading] = useState(true);
	const [connections, setConnections] = useState<RedisTool.Connection[]>([]);
	const [activeId, setActiveId] = useState("");
	const [dbs, setDbs] = useState<number[]>([0]);
	const [selectedDb, setSelectedDb] = useState(0);
	const [selectedDbPreferences, setSelectedDbPreferences] = useState<Record<string, number>>({});
	const [dbSelections] = useState(redisDbSelections);
	const {entries, invalidate, loadOverview} = useRedisOverviews();
	const activeEntry = entries[activeId];
	const overview = activeEntry?.overview;
	const dbOptions = useMemo(() => dbSelections.options(activeId, activeEntry, dbs),
		[activeId, activeEntry, dbSelections, dbs]);
	const dbCount = overview?.databases;
	const invalidDbs = !!dbCount && dbCount > 0 && dbs.some(db => db >= dbCount);
	const awaitingOverview = !overview && !entries[activeId]?.error && dbs.some(db => db > 0);
	const [refreshing, setRefreshing] = useState(false);
	const configRequest = useRef(0);
	const detailRequest = useRef(0);
	// 覆盖连接后保留编辑器草稿，直到用户明确重新选库。
	const [stale, setStale] = useState(false);
	const currentConnections = useRef(connections);
	currentConnections.current = connections;
	const [infoOpen, setInfoOpen] = useState(false);
	const [infoConnectionId, setInfoConnectionId] = useState("");
	const [infoOverview, setInfoOverview] = useState<RedisTool.Overview | null>(null);
	const [infoOverviewLoading, setInfoOverviewLoading] = useState(false);
	const [batchOpen, setBatchOpen] = useState(false);
	const [batchVersion, setBatchVersion] = useState(0);
	const infoOverviewReqRef = useRef(0);
	const activeConnectionScope = activeId && dbs.length ? `${activeId}::db:${selectedDb}` : "";
	const activeConnectionScopeRef = useRef(activeConnectionScope);
	activeConnectionScopeRef.current = stale ? "" : activeConnectionScope;
	const [filterInput, setFilterInput] = useState("");
	const [filterLocked, setFilterLocked] = useState(false);
	const filterInputRef = useRef("");
	const filterPreferenceWriteRef = useRef(Promise.resolve());
	filterInputRef.current = filterInput;
	const [appliedFilter, setAppliedFilter] = useState("");
	const [revision, setRevision] = useState(0);
	const [collapse, setCollapse] = useState(0);
	const [selections, setSelections] = useState<Record<number, RedisSelection>>({});
	const [deleteRequest, setDeleteRequest] = useState<DbTarget[] | null>(null);
	const connection = connections.find(item => item.id === activeId);
	const delimiter = connection?.keyDelimiter || ":";
	const targets = dbs.flatMap(db => {
		const selection = selections[db];
		return selection && (selection.folders.length || selection.keys.length)
			? [{db, scope:activeId + "::db:" + db, selection}] : [];
	});
	const selectedCount = targets.reduce((sum, {selection}) => sum
		+ selection.folders.filter(rule => rule.selected).length + selection.keys.filter(rule => rule.selected).length, 0);
	const [schedule] = useState(() => createScanQueue());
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

	const clearDetail = useCallback(() => {
		detailRequest.current++;
		setDetailLoading(false);
		setValueRefreshing(false);
		setSelectedKey("");
		setKeyDetail(null);
		setKeyExpired(false);
	}, []);

	const chooseDbs = useCallback((values: number[]) => {
		setDbs(values);
		setAppliedFilter(filterInputRef.current);
		setSelectedDb(values[0] ?? 0);
		setSelections({});
		setDeleteRequest(null);
		activeConnectionScopeRef.current = "";
		clearDetail();
		setKeyModalOpen(false);
	}, [clearDetail]);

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
			detailRequest.current++;
			setStale(true);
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
					chooseDbs(dbSelections.read(first.id));
					void loadOverview(first.id);
				}
				if (preferenceRes.code === 200 && preferenceRes.result) {
					setFilterLocked(preferenceRes.result.locked);
					setFilterInput(preferenceRes.result.value);
					setAppliedFilter(preferenceRes.result.locked ? preferenceRes.result.value : "");
				}
				if (dbPreferencesRes.code === 200 && dbPreferencesRes.result) {
					setSelectedDbPreferences(dbPreferencesRes.result);
				}
			})
			.finally(() => setLoading(false));
		// eslint-disable-next-line react-hooks/exhaustive-deps -- initial load only
	}, []);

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
		chooseDbs(item ? dbSelections.read(item.id) : []);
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
			dbSelections.remove(id);
			message.success("已删除");
			const list = await refreshConnections();
			if (list && id === activeId && !stale) activateSavedConnection(list[0]);
		} else message.error(res.message);
	};

	const reloadRootTree = useCallback((filter = filterInputRef.current) => {
		setAppliedFilter(filter);
		setRevision(n => n + 1);
		setSelections({});
	}, []);

	const requestDelete = (items: DbTarget[]) => {
		if (!activeId || stale || !items.length) return;
		if (filterInputRef.current !== appliedFilter) {
			message.info("过滤条件已修改，请先按回车刷新并重新勾选");
			return;
		}
		setDeleteRequest(items);
	};

	useEffect(() => {
		if (activeId && !stale) dbSelections.remember(activeId, dbOptions);
	}, [activeId, stale, dbSelections, dbOptions]);

	useEffect(() => {
		if (!activeId || stale || !invalidDbs || !dbCount) return;
		const valid = dbs.filter(db => db < dbCount);
		dbSelections.save(activeId, valid);
		chooseDbs(valid);
	}, [activeId, stale, dbCount, invalidDbs, dbs, dbSelections, chooseDbs]);

	useEffect(() => {
		if (loading || stale) return;
		clearDetail();
		setDeleteRequest(null);
		if (!filterLocked) {
			setFilterInput("");
			persistFilterPreference({locked: false, value: ""});
		}
		setAppliedFilter(filterLocked ? filterInputRef.current : "");
		// eslint-disable-next-line react-hooks/exhaustive-deps -- 仅连接切换后重置过滤条件
	}, [activeId, loading, stale]);

	const resolveTtlForSave = useCallback((): number | undefined => {
		if (ttlEdit === null || ttlEdit < 0) return undefined;
		return Math.floor(ttlEdit);
	}, [ttlEdit]);

	const recreateKey = useCallback(async (value: unknown, ttl?: number, encoding?: "binary" | "utf8") => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey || !keyDetail) return false;
		const request = detailRequest.current;
		let success = false;
		const res = await redis.createKey(activeConnectionScope, {
			key: selectedKey,
			type: keyDetail.type,
			encoding: keyDetail.type === "string" ? encoding ?? keyDetail.encoding : undefined,
			value,
			ttl
		});
		if (request !== detailRequest.current || activeConnectionScopeRef.current !== activeConnectionScope) return false;
		if (res.code === 200) {
			setTtlStart(performance.now());
			setKeyDetail(prev => prev && prev.key === selectedKey ? {...prev, ttl: ttl && ttl > 0 ? ttl : -1} : prev);
			setKeyExpired(false);
			message.success("Key 已重新创建");
			void loadOverview(activeId);
			success = true;
		} else message.error(res.message);
		return success;
	}, [activeId, activeConnectionScope, selectedKey, keyDetail, loadOverview]);

	const [ttlStart, setTtlStart] = useState(0);
	const ttlRequest = useRef(0);
	const refreshTtlOnly = useCallback(async () => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey) return;
		const ticket = ++ttlRequest.current;
		const request = detailRequest.current;
		const res = await redis.getKeyTtl(activeConnectionScope, selectedKey);
		if (ticket !== ttlRequest.current || res.result?.key !== selectedKey) return;
		if (request !== detailRequest.current || activeConnectionScope !== activeConnectionScopeRef.current) return;
		if (res.code !== 200 || !res.result) return;
		if (!res.result.exists || res.result.ttl === -2) {
			setKeyExpired(true);
			return;
		}
		const ttl = res.result.ttl;
		setTtlStart(performance.now());
		setKeyDetail((prev) => (prev && prev.key === selectedKey ? {...prev, ttl} : prev));
	}, [activeId, activeConnectionScope, selectedKey]);

	const loadDetail = useCallback(async (db: number, key: string) => {
		if (!activeId || !dbs.includes(db)) return;
		const scope = activeId + "::db:" + db;
		activeConnectionScopeRef.current = scope;
		setSelectedDb(db);
		setSelectedKey(key);
		setKeyDetail(null);
		setKeyExpired(false);
		setValueRefreshing(false);
		setDetailLoading(true);
		const request = ++detailRequest.current;
		try {
			const res = await redis.getKeyDetail(scope, key);
			if (request !== detailRequest.current || scope !== activeConnectionScopeRef.current) return;
			if (res.code === 200 && res.result) {
				setTtlStart(performance.now());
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
	}, [activeId, dbs]);

	const refreshValue = useCallback(async () => {
		const key = keyDetail?.key ?? selectedKey;
		if (!activeId || !key) return;
		setValueRefreshing(true);
		const request = ++detailRequest.current;
		ttlRequest.current++;
		try {
			const res = await redis.getKeyDetail(activeConnectionScope, key);
			if (request !== detailRequest.current || activeConnectionScope !== activeConnectionScopeRef.current) return;
			if (res.code === 200 && res.result) {
				setKeyExpired(false);
				setTtlStart(performance.now());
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

	const saveTtl = async () => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey || !keyDetail) return;
		const request = detailRequest.current;
		const ttl = resolveTtlForSave();
		if (keyExpired) {
			if (await recreateKey(getDetailValue(keyDetail), ttl) && request === detailRequest.current) {
				setTtlEdit(null);
				await refreshTtlOnly();
			}
			return;
		}
		const res = await redis.updateKeyTtl(activeConnectionScope, {key: selectedKey, ttl: ttl ?? 0});
		if (request !== detailRequest.current) return;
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
				parsed = redisCollection(values.type, values.value);
			} catch (error) {
				message.error(error instanceof Error && !(error instanceof SyntaxError) ? error.message : "初始值必须是合法 JSON");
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
		const request = detailRequest.current;
		const res = await redis.deleteKey(activeConnectionScope, selectedKey);
		if (request !== detailRequest.current) return;
		if (activeConnectionScopeRef.current !== activeConnectionScope) return;
		if (res.code === 200) {
			message.success("已删除");
			void loadOverview(activeId);
			clearDetail();
			reloadRootTree();
		} else message.error(res.message);
	};

	const handleDeleteDone = () => {
		if (deleteRequest?.some(item => item.scope === activeConnectionScopeRef.current &&
			isRedisKeySelected(item.selection, selectedKey, delimiter))) clearDetail();
		void loadOverview(activeId);
		reloadRootTree(appliedFilter);
	};

	const refreshBatchScopes = (scopes: string[]) => {
		for (const id of new Set(scopes.map(scope => scope.slice(0, scope.lastIndexOf("::db:"))))) {
			void loadOverview(id);
		}
		if (scopes.includes(activeConnectionScopeRef.current)) clearDetail();
		if (dbs.some(db => scopes.includes(activeId + "::db:" + db))) reloadRootTree(appliedFilter);
	};

	const handleBatchDrawerDone = (payload: {
		results?: RedisTool.RedisBatchTargetResult[];
		forceResults?: RedisTool.RedisBatchForceResult["results"];
	}) => refreshBatchScopes([...(payload.results ?? []), ...(payload.forceResults ?? [])]
		.map(row => row.connectionId + "::db:" + row.db));

	const saveString = async (value: string, encoding: "binary" | "utf8") => {
		if (activeConnectionScopeRef.current !== activeConnectionScope || !activeId || !selectedKey || !keyDetail) return;
		const request = detailRequest.current;
		if (keyExpired) {
			if (!await recreateKey(value, resolveTtlForSave(), encoding)) return;
			await refreshTtlOnly();
		} else {
			const res = await redis.updateKey(activeConnectionScope, {key: selectedKey, value, encoding});
			if (request !== detailRequest.current || activeConnectionScopeRef.current !== activeConnectionScope) return;
			if (res.code !== 200) {
				message.error(res.message);
				return;
			}
			message.success("已保存");
		}
		if (request === detailRequest.current && activeConnectionScopeRef.current === activeConnectionScope) {
			setKeyDetail(prev => prev?.type === "string" && prev.key === selectedKey ? {...prev, value, encoding} : prev);
		}
	};

	if (loading) {
		return <Flex justify="center" style={{padding: 48}}><Spin size="large" /></Flex>;
	}

	return (
		<div className="redis-page">
			{stale && <Alert type="warning" showIcon title="连接已变更，已暂停 Key 操作。请在左侧重新选择连接，重新选择将丢弃当前未保存的编辑。" />}
			<Flex gap={12} className="redis-page-body">
				<RedisConnections connections={connections} activeId={stale ? "" : activeId}
					entries={entries} refreshing={refreshing} loadOverview={loadOverview}
					onSelect={id => {
						if (id === activeId && !stale) return;
						activateSavedConnection(connections.find(item => item.id === id));
					}}
					onInfo={openServerInfo} onEdit={openConnModal} onDelete={removeConnection}
					onBatch={() => setBatchOpen(true)} onRefresh={() => void refreshConnections(activeId && !stale ? [activeId] : [])} />

				<div className="redis-key-workspace" inert={stale}>
				{/* 中栏：Keys */}
				<Card
					title="Keys"
					size="small"
					className="redis-panel-card redis-keys-card"
					styles={{body: {display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden"}}}
				>
					<Flex gap={8} align="center" style={{marginBottom: 8}}>
						<Text type="secondary" title={activeId && !overview?.databases ? "未获取到库总数，全选仅覆盖已列出的 DB" : undefined}>DB</Text>
						<RedisDbPicker
							options={dbOptions}
							value={activeId ? dbs : []}
							disabled={!activeId || refreshing || stale}
							onChange={values => {
								if (!dbSelections.save(activeId, values)) message.warning("本地存储不可用，DB 选择仅在当前页面保留");
								chooseDbs(values);
							}}
						/>
						<Input
							allowClear
							disabled={!activeId || !dbs.length}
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
						<Button icon={<ReloadOutlined />} disabled={!dbs.length} onClick={() => {
							if (activeId && (!overview || overview.keyspaceAvailable === false)) void loadOverview(activeId);
							reloadRootTree();
						}} />
					</Flex>
					<Flex gap={8} style={{marginBottom: 8}}>
						<Button
							type="primary" disabled={!activeId || dbs.length !== 1} title="请选择一个 DB 后新建 Key"
							style={{flex: 1}}
							onClick={() => {
								keyForm.resetFields();
								keyForm.setFieldsValue({type: "string", value: ""});
								setKeyModalOpen(true);
							}}
						>
							新建 Key
						</Button>
						<Button danger disabled={!selectedCount} onClick={() => requestDelete(targets)}>
							删除选中 ({selectedCount})
						</Button>
						<Button
							disabled={!selectedCount}
							onClick={() => setSelections({})}
						>
							取消勾选
						</Button>
						<ActionButton action="collapse" label="全部收起" onClick={() => setCollapse(n => n + 1)} />
					</Flex>
					<div className="redis-panel-scroll redis-keys-scroll">
						{!activeId || !dbs.length ? <Text type="secondary">请选择连接和 DB</Text> :
							!stale && awaitingOverview ? <Spin /> : !stale && !invalidDbs && dbs.map(db => {
								const scope = activeId + "::db:" + db;
								return <RedisDbTree key={JSON.stringify([scope, revision, appliedFilter])} activeConnectionScope={scope}
									db={db} multi={dbs.length > 1} appliedFilter={appliedFilter} delimiter={delimiter}
									collapse={collapse} selection={selections[db] ?? emptySelection()}
									selectedKey={selectedDb === db ? selectedKey : ""}
									onCheck={selection => setSelections(prev => ({...prev, [db]:selection}))}
									requestDelete={selection => requestDelete([{scope, db, selection}])}
									loadDetail={key => void loadDetail(db, key)} schedule={schedule}/>;
							})}
					</div>
				</Card>

				{/* 右栏：值编辑 */}
				<Card
					title={selectedKey ? "DB " + selectedDb + " · " + selectedKey : "值编辑"}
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
										{!keyExpired && keyDetail.ttl >= 0 && (
											<TtlBadge key={ttlStart} ttl={keyDetail.ttl} start={ttlStart} active={!stale && keepAliveActive} refresh={refreshTtlOnly}/>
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

			{deleteRequest && !stale && (
				<RedisDeleteModal
					targets={deleteRequest}
					connectionName={connection?.name ?? activeId}
					delimiter={delimiter}
					filter={appliedFilter}
					onClose={() => setDeleteRequest(null)}
					onDone={handleDeleteDone}
				/>
			)}

			<RedisBatchDrawer key={batchVersion}
				open={batchOpen}
				onClose={() => setBatchOpen(false)}
				connections={connections}
				selectedDbPreferences={selectedDbPreferences}
				multiSource={targets.length > 1}
				selection={!stale && targets.length === 1 ? targets[0].selection : emptySelection()}
				delimiter={delimiter}
				filter={appliedFilter}
				onDeleteDone={refreshBatchScopes}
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
