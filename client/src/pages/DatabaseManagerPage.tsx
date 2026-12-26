import {useConnectionSharing, sharedName, useRefreshOnReturn} from "./connectionSharing";
import {ActionButton, ConnectionPanel, PanelSearch} from "../components/PanelControls.tsx";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import {userStorage} from "../utils/userStorage.ts";
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from "react";
import {databaseNameMatcher, DatabaseTreeCache} from "../utils/databaseTreeSearch.ts";
import {
	DatabaseOutlined, DeleteOutlined, EditOutlined, EyeOutlined, LoadingOutlined, MoreOutlined,
	ReloadOutlined, TableOutlined
} from "@ant-design/icons";
import {Alert, App, Button, Dropdown, Empty, Input, Modal, Popconfirm, Tag, Tooltip, Tree} from "antd";
import type {InputRef, MenuProps, TreeDataNode} from "antd";
import {
	databaseConsoleNameLimit, type DatabaseConsole, type DatabaseConsoleDraft, type DatabaseDdlDefinition, type DatabaseTable, type DatabaseTableTab, type DatabaseTarget, type MysqlProfile,
} from "../../../shared/databaseManager.ts";
import DatabaseConnectionModal from "../components/DatabaseConnectionModal.tsx";
import DatabaseTableWorkspace from "../components/DatabaseTableWorkspace.tsx";
import {DatabaseExportContext, DatabaseExportQueue} from "../components/databaseExportQueue.ts";
import DatabaseExportButton from "../components/DatabaseExportButton.tsx";
import {saveDownload} from "../utils/saveDownload.ts";
import DatabaseQueryConsole, {closeConsoleSession} from "../components/DatabaseQueryConsole.tsx";
import {queryId as sessionId, resumeDesktopRun, saveDesktopRun, takeQueryRun, type QueryRun} from "../utils/databaseQueryRun.ts";
import {isDesktopApp} from "../http/apiBase.ts";
import DatabaseConsoleHistory from "../components/DatabaseConsoleHistory.tsx";
import {useDatabaseConsoleDrafts} from "../components/useDatabaseConsoleDrafts.ts";
import DatabaseDdlModal, {type DatabaseDdlTarget} from "../components/DatabaseDdlModal.tsx";
import {ddlMessage} from "../components/databaseSqlHover.ts";
import DatabaseDdlWorkspace from "../components/DatabaseDdlWorkspace.tsx";
import {RequestTabBar} from "../components/httpClient/RequestTabBar.tsx";
import {getRequestTabCloseKeys, nextRequestTabAfterClose, requestTabId, type RequestTabCloseScope} from "../components/httpClient/requestTabs.ts";
import manager from "../http/databaseManager.ts";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import "./DatabaseManagerPage.css";

type Path = [connectionId: string, database?: string, table?: string];
type SourceTab = {previousProfile?: MysqlProfile; id: string; session: string; connectionId: string; database?: string; table?: string;
	tableTabId?: number; console?: DatabaseConsole; resume?: QueryRun; revision: number; definition?: never};
type DdlTab = DatabaseTarget & {id: string; definition: DatabaseDdlDefinition; sourceId: string; sourceSession?: string;
	session?: never; tableTabId?: never; console?: never};
type WorkspaceTab = SourceTab | DdlTab;
const pathKey = (path: Path) => JSON.stringify(path.filter((part) => part !== undefined));
const workspaceId = "database-tab-workspace";
const activeTabStorageKey = "database-manager-active-tab";
const quote = (identifier: string) => "`" + identifier.replace(/`/g, "``") + "`";
const consoleTab = (console: DatabaseConsole, resume?: QueryRun): SourceTab => ({id: `query:${console.id}`, session: resume?.session ?? sessionId(), resume,
	connectionId: console.connectionId, database: console.database ?? undefined, console, revision: 0});
const tableTab = ({id, ...target}: DatabaseTableTab): SourceTab => ({
	...target, id: `table:${id}`, tableTabId: id, session: sessionId(), revision: 0,
});

function readActiveTabKey(): string | null {
	try {
		return userStorage.getItem(activeTabStorageKey);
	} catch {
		return null;
	}
}

export default function DatabaseManagerPage() {
	const share = useConnectionSharing("mysql");
	const active = useKeepAliveActive();
	const {message, modal, notification} = App.useApp();
	const [profiles, setProfiles] = useState<MysqlProfile[]>([]);
	const [profilesLoaded, setProfilesLoaded] = useState(false);
	const sharedVersions = useRef(new Map<string, number>());
	const [listError, setListError] = useState("");
	const [revision, setRevision] = useState(0);
	const [opened, setOpened] = useState<React.Key[]>([]);
	const [cache] = useState(() => new DatabaseTreeCache(manager));
	const branches = useSyncExternalStore(cache.subscribe, cache.snapshot);
	useEffect(() => () => cache.dispose(), [cache]);
	const [filter, setFilter] = useState("");
	const searchInput = useRef<InputRef>(null);
	const [searchOpened, setSearchOpened] = useState<{collapseAll?: boolean; overrides: Map<string, boolean>}>();
	const [tabs, setTabs] = useState<WorkspaceTab[]>([]);
	const tabsRef = useRef(tabs);
	const [activeKey, setActiveKey] = useState<string | null>(null);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [exportQueue] = useState(() => new DatabaseExportQueue(saveDownload));
	useEffect(() => () => exportQueue.dispose(), [exportQueue]);
	const [nameEntry, setNameEntry] = useState<{console: DatabaseConsole; name: string}>();
	const [renaming, setRenaming] = useState(false);
	const nameInput = useRef<InputRef>(null);
	const [closingTabs, setClosingTabs] = useState<ReadonlySet<string>>();
	const [workspaceLoadError, setWorkspaceLoadError] = useState("");
	const workspaceLoaded = useRef(false);
	const consoleOperation = useRef(false);
	const drafts = useDatabaseConsoleDrafts();
	const [editor, setEditor] = useState<{profile: MysqlProfile | null}>();
	const [ddl, setDdl] = useState<DatabaseDdlTarget>();
	const [removingId, setRemovingId] = useState<string>();
	const dirtyTabs = useRef(new Set<string>());
	const treeScrollRef = useRef<HTMLDivElement>(null);
	const pendingLocate = useRef<{tabId: string; connectionId: string; database: string}>(undefined);
	const activeTab = tabs.find(({id}) => id === activeKey);
	const temporarySelected = activeTab?.definition?.kind === "temporary";
	const selected = activeTab?.table && activeTab.database && !temporarySelected ? activeTab : undefined;
	const query = filter.trim().toLowerCase();

	useLayoutEffect(() => {tabsRef.current = tabs;}, [tabs]);

	const listRequest = useRef(0);
	const [refreshing, setRefreshing] = useState(false);
	const latestDraft = useRef(new Map<string, DatabaseConsoleDraft>());
	const reloadTree = useRef(false);
	const refreshConnections = useCallback(async (manual = false) => {
		const request = ++listRequest.current;
		setRefreshing(true);
		const response = await manager.list();
		if (request !== listRequest.current) return;
		setRefreshing(false);
		if (!response.success) {
			setListError(response.message);
			return;
		}
		reloadTree.current = manual;
		// Table workspaces depend on profile identity. A list refresh must not rerun their queries.
		setProfiles(current => {
			const existing = new Map(current.map(item => [item.id, item]));
			return response.result.map(item => {
				const previous = existing.get(item.id);
				return previous && JSON.stringify(previous) === JSON.stringify(item) ? previous : item;
			});
		});
		setProfilesLoaded(true);
		setListError("");
	}, []);
	useEffect(() => {
		void refreshConnections();
		return () => {listRequest.current++;};
	}, [refreshConnections, revision]);
	useRefreshOnReturn(refreshConnections);

	const workspaceReady = active && (!isDesktopApp() || profilesLoaded);
	useEffect(() => {
		if (!workspaceReady || workspaceLoaded.current) return;
		let valid = true;
		setWorkspaceLoadError("");
		void manager.listWorkspaceTabs().then(async (response) => {
			if (!valid) return;
			if (!response.success) {
				setWorkspaceLoadError(response.message);
				return;
			}
			const restored = isDesktopApp()
				? await Promise.all(response.result.map(async entry => entry.kind === "table" ? tableTab(entry.tab)
					: consoleTab(entry.console, await resumeDesktopRun(entry.console))))
				: response.result.map(entry => entry.kind === "table" ? tableTab(entry.tab) : consoleTab(entry.console, takeQueryRun(entry.console)));
			if (!valid) {
				for (const tab of restored) {
					if (tab.console && tab.resume) saveDesktopRun(tab.console, tab.resume);
				}
				return;
			}
			workspaceLoaded.current = true;
			const saved = readActiveTabKey();
			setTabs((current) => [...restored.filter((tab) => !current.some(({id}) => id === tab.id)), ...current]);
			setActiveKey((key) => key ?? restored.find(({id}) => id === saved)?.id ?? restored.at(-1)?.id ?? null);
		});
		return () => {valid = false;};
	}, [workspaceReady, revision]);

	useEffect(() => {
		if (!workspaceLoaded.current) return;
		const selected = activeTab?.definition ? tabs.find(({id}) => id === activeTab.sourceId) : activeTab;
		const restorable = selected ?? tabs.findLast((tab) => !tab.definition);
		try {
			if (restorable) userStorage.setItem(activeTabStorageKey, restorable.id);
			else userStorage.removeItem(activeTabStorageKey);
		} catch {
			// Tab selection stays usable when browser storage is unavailable.
		}
	}, [activeTab, tabs]);

	useLayoutEffect(() => {
		const locate = pendingLocate.current;
		if (!locate) return;
		if (locate.tabId !== activeKey) {
			pendingLocate.current = undefined;
			return;
		}
		const branch = branches.get(locate.connectionId);
		if (branch?.root.pending || branch?.tables.get(locate.database)?.pending) return;
		pendingLocate.current = undefined;
		const row = treeScrollRef.current?.querySelector(".ant-tree-node-selected");
		if (row) row.scrollIntoView({block: "nearest", inline: "nearest"});
		else void message.warning("当前表未在连接树中找到");
	}, [opened, branches, activeKey, message]);

	const locateSelected = () => {
		if (!selected?.database) return;
		const {connectionId, database} = selected;
		const connectionKey = pathKey([connectionId]);
		const databaseKey = pathKey([connectionId, database]);
		pendingLocate.current = {tabId: selected.id, connectionId, database};
		cache.search("");
		void cache.load(connectionId);
		void cache.load(connectionId, database);
		setFilter("");
		setOpened((keys) => [...new Set([...keys, connectionKey, databaseKey])]);
	};

	const forget = useCallback((id: string) => {
		cache.forget(id);
		setOpened(current => current.filter(key => (JSON.parse(String(key)) as Path)[0] !== id));
	}, [cache]);

	useLayoutEffect(() => {
		if (!profilesLoaded) return;
		const versions = new Map(profiles.filter(share.received).map(item => [item.id, item.updateAt]));
		const previous = sharedVersions.current;
		const affected = new Set([...previous.keys()].filter(id => previous.get(id) !== versions.get(id)));
		sharedVersions.current = versions;
		if (affected.size || versions.size !== previous.size) {
			setSearchOpened(undefined);
			for (const id of affected) forget(id);
			setDdl(current => current && affected.has(current.connectionId) ? undefined : current);
			setNameEntry(current => current && affected.has(current.console.connectionId) ? undefined : current);
		}

		// Late workspace responses can still contain tabs from a revoked share.
		const removed = new Set<string>();
		const replacements = new Map<string, SourceTab>();
		for (const tab of tabs) {
			const id = tab.connectionId;
			if (id.startsWith("share-") && !versions.has(id)) {
				removed.add(tab.id);
			} else if (affected.has(id)) {
				if (tab.definition) removed.add(tab.id);
				else {
					const draft = latestDraft.current.get(tab.id);
					replacements.set(tab.id, {...tab, session: sessionId(), resume: undefined, previousProfile: undefined,
						console: tab.console && draft ? {...tab.console, ...draft} : tab.console,
						database: draft ? draft.database ?? undefined : tab.database});
				}
			}
		}
		if (!removed.size && !replacements.size) return;
		for (const key of [...removed, ...replacements.keys()]) dirtyTabs.current.delete(key);
		setTabs(current => current.filter(tab => !removed.has(tab.id)).map(tab => replacements.get(tab.id) ?? tab));
		if (removed.size) setActiveKey(key => nextRequestTabAfterClose(tabs.map(tab => tab.id), removed, key));
	}, [profilesLoaded, profiles, tabs, forget]);

	const hasQuery = !!query;
	useLayoutEffect(() => {
		cache.sync(profiles);
		if (reloadTree.current) {
			reloadTree.current = false;
			cache.refreshAll(hasQuery);
		}
	}, [cache, profiles, hasQuery]);

	useEffect(() => {
		if (!active || !query || !profiles.length) {
			cache.search("");
			return;
		}
		const timer = setTimeout(() => cache.search(query), 200);
		return () => clearTimeout(timer);
	}, [active, cache, query, profiles]);

	useDataImportSuccess("mysql", ({overwritten}) => {
		const affected = new Map(profiles.filter(item => !share.received(item) && overwritten.mysql?.includes(item.name)).map(item => [item.id, item]));
		if (affected.size) {
			for (const id of affected.keys()) forget(id);
			setTabs(items => items.map(tab => {
				const previousProfile = affected.get(tab.connectionId);
				return !tab.definition && !tab.previousProfile && previousProfile ? {...tab, previousProfile} : tab;
			}));
		}
		void refreshConnections();
	});

	const reconnect = (tab: SourceTab) => {
		if (tab.console) closeConsoleSession(tab.connectionId, tab.session);
		const draft = latestDraft.current.get(tab.id);
		const nextSession = sessionId();
		dirtyTabs.current.delete(tab.id);
		setTabs(items => items.map(item => item === tab ? {
			...tab, session: nextSession, resume: undefined, previousProfile: undefined,
			console: tab.console && draft ? {...tab.console, ...draft} : tab.console,
			database: draft ? draft.database ?? undefined : tab.database
		} : item));
	};

	const refresh = (path: Path) => {
		const parent: Path = [path[0], path[1]];
		const key = pathKey(parent);
		setOpened((keys) => keys.includes(key) ? keys : [...keys, key]);
		if (path[2]) {
			setTabs((items) => items.map((item) => !item.definition && item.connectionId === path[0] && item.database === path[1] && item.table === path[2]
				? {...item, revision: item.revision + 1} : item));
		}
		void cache.load(path[0], path[1], true);
	};

	const saved = (profile: MysqlProfile) => {
		setProfiles((current) => current.some(({id}) => id === profile.id)
			? current.map((item) => item.id === profile.id ? profile : item) : [profile, ...current]);
		setEditor(undefined);
		forget(profile.id);
		refresh([profile.id]);
		for (const tab of tabs) if (tab.connectionId === profile.id) dirtyTabs.current.delete(tab.id);
	};

	const addTableTab = async (target: DatabaseTarget) => {
		const existing = tabs.find((item) => !item.definition && item.connectionId === target.connectionId &&
			item.database === target.database && item.table === target.table);
		if (existing) {
			setActiveKey(existing.id);
			return;
		}
		if (consoleOperation.current) return;
		consoleOperation.current = true;
		try {
			const response = await manager.openTableTab(target);
			if (!response.success) {
				void message.error(response.message);
				return;
			}
			const tab = tableTab(response.result);
			setTabs((current) => current.some(({id}) => id === tab.id) ? current : [...current, tab]);
			setActiveKey(tab.id);
		} finally {
			consoleOperation.current = false;
		}
	};

	const showDdl = (source: SourceTab, definition: DatabaseDdlDefinition) => {
		const {target, kind} = definition;
		const sourceSession = kind === "temporary" ? source.session : undefined;
		const id = `ddl:${JSON.stringify([source.id, target.database, target.table, sourceSession])}`;
		const tab: DdlTab = {...target, id, definition, sourceId: source.id, sourceSession};
		setTabs((current) => {
			const items = current.filter((item) => item.id !== id);
			const index = items.findIndex((item) => item.id === source.id && item.session === source.session);
			if (index < 0) return current;
			items.splice(index + 1, 0, tab);
			return items;
		});
		setActiveKey((key) => key === source.id ? id : key);
	};

	const openTableDdl = async (source: SourceTab, target: DatabaseTarget) => {
		const findOpenDdl = () => tabsRef.current.find((item) => item.definition && item.definition.kind !== "temporary" &&
			item.connectionId === target.connectionId && item.database === target.database && item.table === target.table);
		const existing = findOpenDdl();
		if (existing) {
			setActiveKey(existing.id);
			return;
		}
		const response = await manager.ddlDefinition(target);
		const opened = findOpenDdl();
		if (opened) setActiveKey((key) => key === source.id ? opened.id : key);
		else if (response.success) showDdl(source, response.result);
		else notification.error({key: `ddl-open-${JSON.stringify(target)}`, title: ddlMessage(response.message)});
	};

	const openConsole = async (request: () => Promise<AppClient.Result<DatabaseConsole>>): Promise<boolean> => {
		if (consoleOperation.current) return false;
		consoleOperation.current = true;
		try {
			const response = await request();
			if (!response.success) {
				void message.error(response.message);
				return false;
			}
			const tab = consoleTab(response.result);
			setTabs((current) => current.some(({id}) => id === tab.id) ? current : [...current, tab]);
			setActiveKey(tab.id);
			return true;
		} finally {
			consoleOperation.current = false;
		}
	};

	const submitConsoleName = async () => {
		const name = nameEntry?.name.trim();
		if (!nameEntry || !name || consoleOperation.current) return;
		const target = nameEntry.console;
		if (name === target.name) {
			setNameEntry(undefined);
			return;
		}
		consoleOperation.current = true;
		setRenaming(true);
		try {
			const response = await manager.renameConsole(target, name);
			if (!response.success) {
				void message.error(response.message);
				return;
			}
			setTabs((current) => current.map((tab) => !tab.definition && tab.console?.id === target.id && tab.console.generation === target.generation
				? {...tab, console: {...tab.console, name}} : tab));
			setNameEntry(undefined);
		} finally {
			setRenaming(false);
			consoleOperation.current = false;
		}
	};

	const remove = async (id: string) => {
		if (consoleOperation.current) return;
		consoleOperation.current = true;
		const removedTabs = tabs.filter((tab) => tab.connectionId === id);
		const removed = new Set(removedTabs.map((tab) => tab.id));
		setClosingTabs(removed);
		try {
			const saved = await Promise.all(removedTabs.flatMap(({console}) => console ? [drafts.flush(console)] : []));
			if (saved.some((ok) => !ok)) {
				void message.error("SQL 草稿保存失败，连接未移除");
				return;
			}
			const response = await manager.remove(id);
			if (!response.success) {
				void message.error(response.message);
				return;
			}
			setRemovingId(undefined);
			forget(id);
			setProfiles((current) => current.filter((profile) => profile.id !== id));
			removed.forEach((key) => {dirtyTabs.current.delete(key); latestDraft.current.delete(key);});
			setTabs((current) => current.filter((tab) => !removed.has(tab.id)));
			setActiveKey((key) => nextRequestTabAfterClose(tabs.map((tab) => tab.id), removed, key));
			if (!workspaceLoaded.current) setRevision((current) => current + 1);
		} finally {
			setClosingTabs(undefined);
			consoleOperation.current = false;
		}
	};

	const closeTabs = async (key: string, scope: RequestTabCloseScope) => {
		if (consoleOperation.current) return false;
		const keys = tabs.map((tab) => tab.id);
		const removed = new Set(getRequestTabCloseKeys(keys, key, scope));
		if (!removed.size) return false;
		consoleOperation.current = true;
		setClosingTabs(removed);
		try {
			if ([...removed].some((item) => dirtyTabs.current.has(item))) {
				const confirmed = await new Promise<boolean>((resolve) => modal.confirm({
					title: "关闭标签并回滚事务？", content: "关闭的标签中有未提交的修改。", okText: "回滚并关闭", cancelText: "取消",
					onOk: () => resolve(true), onCancel: () => resolve(false)
				}));
				if (!confirmed) return false;
			}
			const removedTabs = tabs.filter((tab) => removed.has(tab.id));
			const consoles = removedTabs.flatMap(({console}) => console ? [console] : []);
			const tableTabs = removedTabs.flatMap(({tableTabId}) => tableTabId === undefined ? [] : [tableTabId]);
			const saved = await Promise.all(consoles.map(drafts.flush));
			if (saved.some((ok) => !ok)) {
				void message.error("SQL 草稿保存失败，标签未关闭");
				return false;
			}
			if (consoles.length || tableTabs.length) {
				const response = await manager.closeWorkspaceTabs(consoles.map(({id, generation}) => ({id, generation})), tableTabs);
				if (!response.success) {
					void message.error(response.message);
					return false;
				}
			}
			setTabs((items) => items.filter((item) => !removed.has(item.id)));
			setActiveKey((current) => nextRequestTabAfterClose(keys, removed, current));
			if (!workspaceLoaded.current) setRevision((current) => current + 1);
			for (const tab of removedTabs) {
				dirtyTabs.current.delete(tab.id);
				latestDraft.current.delete(tab.id);
				if (tab.session) closeConsoleSession(tab.connectionId, tab.session);
			}
			return true;
		} finally {
			setClosingTabs(undefined);
			consoleOperation.current = false;
		}
	};

	const onNewQuery = (profile: MysqlProfile, database?: string, table?: string) => {
		const initialDatabase = (profile.settings?.switchSchema ?? "auto") === "auto" ? database : undefined;
		const sql = database && table ? "SELECT * FROM " + quote(database) + "." + quote(table) + " LIMIT 100;" : "";
		void openConsole(() => manager.createConsole(profile.id, {database: initialDatabase ?? null, sql}));
	};
	const contextMenu = (profile: MysqlProfile, database: string, item?: DatabaseTable): MenuProps => ({
		onClick: ({domEvent}) => domEvent.stopPropagation(),
		items: [
			{key: "query", label: "新建查询", onClick: () => onNewQuery(profile, database, item?.name)},
			{key: "edit", label: item ? "修改表" : "修改架构", disabled: profile.settings?.readOnly || item?.type === "view",
				onClick: () => setDdl({connectionId: profile.id, database, table: item?.name})},
			{key: "reload", label: "刷新", onClick: () => refresh([profile.id, database, item?.name])}
		]
	});

	const searchExpanded: string[] = [];
	const matches = databaseNameMatcher(query);
	const searching = hasQuery && profiles.some(({id}) => {
		const branch = branches.get(id);
		return branch?.catalog !== "ready" && branch?.catalog !== "failed" && branch?.preview?.query !== query;
	});
	const failures = hasQuery ? profiles.filter(({id}) => branches.get(id)?.catalog === "failed").map(p => p.name) : [];
	const searchWarning = failures.length > 0 && (
		<Tooltip title={failures.join("、")}>
			<Alert type="warning" showIcon title={`${failures.length} 个连接未能加载完整清单，请刷新重试`} />
		</Tooltip>
	);
	const tree = profiles.flatMap((profile): TreeDataNode[] => {
		const profileKey = pathKey([profile.id]);
		const branch = branches.get(profile.id);
		const entry = branch?.root;
		const discovery = entry?.value;
		const status = entry?.pending ? "连接中"
			: branch?.catalog === "loading" ? "后台加载" : branch?.catalog === "queued" ? "等待加载"
			: branch?.catalog === "searching" ? "搜索中" : undefined;
		// A narrower filter can already use the matching subset while the catalog is loading.
		const preview = query && branch?.preview && databaseNameMatcher(branch.preview.query)(query)
			? branch.preview.tables : undefined;
		const profileMatches = !query || matches(profile.name);
		const profileExpanded = searchOpened?.overrides.get(profileKey) ?? !searchOpened?.collapseAll;
		const known = query || opened.includes(profileKey) ? discovery?.databases ?? [] : [];
		const allDatabases = preview ? [...new Set([...known, ...preview.keys()])] : known;
		const databaseNodes = allDatabases.flatMap((database): TreeDataNode[] => {
			const visible = profile.settings?.databases;
			if (visible && !visible.includes(database)) return [];
			const key = pathKey([profile.id, database]);
			const state = branch?.tables.get(database);
			const hits = preview?.get(database);
			let tables = state?.value ?? hits ?? [];
			if (state?.value && hits?.length) {
				tables = [...new Map([...state.value, ...hits].map(item => [item.name, item])).values()];
			}
			// A matching parent does not make every descendant a search hit.
			const items = query ? tables.filter(item => matches(item.name)) : opened.includes(key) ? tables : [];
			if (query && !matches(database) && !items.length) return [];
			if (query && profileExpanded && items.length && searchOpened?.overrides.get(key) !== false) searchExpanded.push(key);
			return [{
				key, isLeaf: hasQuery && !items.length, icon: state?.pending ? <LoadingOutlined /> : <DatabaseOutlined />,
				title: <Dropdown trigger={["contextMenu"]} menu={contextMenu(profile, database)}>
					<div className="database-tree-title">
						<span className="database-tree-label" title={database}>{database}</span>
						{state?.pending && <Tag>读取表中</Tag>}
						<Button className="database-tree-action" type="text" size="small" icon={<ReloadOutlined />} aria-label={`刷新表 ${database}`}
							onClick={(event) => {event.stopPropagation(); refresh([profile.id, database]);}} />
					</div>
				</Dropdown>,
				children: state?.error && !items.length ? [{key: key + "-error", selectable: false, isLeaf: true,
					title: <Button type="link" size="small" danger title={state.error} onClick={() => refresh([profile.id, database])}>加载失败，重试</Button>}]
					: items.map((item) => ({
						key: pathKey([profile.id, database, item.name]), isLeaf: true,
						title: <Dropdown trigger={["contextMenu"]} menu={contextMenu(profile, database, item)}>
							<span className="database-tree-label" title={item.name}>{item.name}</span>
						</Dropdown>,
						icon: item.type === "view" ? <EyeOutlined /> : <TableOutlined />
					}))
			}];
		});
		if (!profileMatches && !databaseNodes.length) return [];
		if (query && profileExpanded && databaseNodes.length) searchExpanded.push(profileKey);
		return [{
			key: profileKey, isLeaf: hasQuery && !databaseNodes.length,
			icon: () => null,
			title: <Dropdown trigger={["contextMenu"]} menu={{onClick: ({domEvent}) => domEvent.stopPropagation(), items: [
				{key: "query", label: "新建查询", onClick: () => onNewQuery(profile)},
				{key: "reload", label: "刷新数据库", icon: <ReloadOutlined />, onClick: () => refresh([profile.id])},
				share.menuItem(profile),
				share.received(profile) ? null : {key: "edit", label: "编辑连接", icon: <EditOutlined />, onClick: () => setEditor({profile})},
				share.received(profile) ? null : {key: "remove", label: "移除连接", icon: <DeleteOutlined />, danger: true, onClick: () => setRemovingId(profile.id)}
			]}}>
				<span className="database-tree-title database-tree-connection">
					<span className="database-tree-connection-icon" aria-hidden="true">
						{entry?.pending ? <LoadingOutlined /> : <DatabaseOutlined />}
					</span>
					<Popconfirm title={`移除连接「${profile.name}」？`} description="只移除本地保存的连接配置。" trigger={[]}
						open={removingId === profile.id} placement="bottomRight" okText="移除" cancelText="取消"
						okButtonProps={{danger: true}} onConfirm={() => remove(profile.id)}
						onPopupClick={(event) => event.stopPropagation()}
						onOpenChange={(open) => {
							if (!open) setRemovingId((current) => current === profile.id ? undefined : current);
						}}>
						<span className="database-tree-label" title={`${profile.host}:${profile.port}`}>{sharedName(profile)}</span>
					</Popconfirm>
					{status ? <Tag>{status}</Tag> : discovery?.version && <Tag>{discovery.version.split(/[ -]/)[0]}</Tag>}
				</span>
			</Dropdown>,
			children: entry?.error && !databaseNodes.length ? [{key: profileKey + "-error", selectable: false, isLeaf: true,
				title: <Button type="link" size="small" danger title={entry.error} onClick={() => refresh([profile.id])}>加载失败，重试</Button>}]
				: databaseNodes
		}];
	});

	const visibleOpened = query ? searchExpanded : opened;
	const descriptors = useMemo(() => tabs.map((tab) => {
		const console = tab.console;
		const name = tab.table ?? console?.name ?? "查询";
		return {
			key: tab.id, name, method: tab.definition ? "DDL" : tab.table ? "表" : "SQL",
			title: [profiles.find(({id}) => id === tab.connectionId)?.name, tab.database,
				console ? `${name}（双击重命名）` : name].filter(Boolean).join(" / "),
			onDoubleClick: console ? () => setNameEntry({console, name}) : undefined
		};
	}), [tabs, profiles]);

	return (
		<div className="database-manager-page">
			<ConnectionPanel title="数据库连接" aria-label="MySQL 连接列表" actions={<>
				<ActionButton action="refresh" label="刷新连接" loading={refreshing} onClick={() => void refreshConnections(true)} />
				<ActionButton action="collapse" disabled={visibleOpened.length === 0}
					onClick={() => {
						if (!query) return setOpened([]);
						setSearchOpened({collapseAll: true, overrides: new Map()});
						searchInput.current?.focus();
					}} />
				<Tooltip title={temporarySelected ? "临时表仅在来源查询会话中可见" : undefined}>
					<span><ActionButton action="locate" label="定位当前表" disabled={!selected} onClick={locateSelected} /></span>
				</Tooltip>
				<ActionButton action="add" label="新建连接" onClick={() => setEditor({profile: null})} />
			</>} search={<PanelSearch ref={searchInput} {...(searching ? {prefix: <LoadingOutlined />} : {})}
				aria-label="搜索数据库连接树" placeholder="搜索连接、数据库或表" value={filter}
				onPressEnter={event => {
					if (!query || event.nativeEvent.isComposing || event.repeat) return;
					event.preventDefault();
					setSearchOpened(undefined);
					cache.search(query, {retryFailed: true});
				}}
				onChange={(event) => {setFilter(event.target.value); setSearchOpened(undefined);}} />}>
				{listError && <Alert showIcon type="error" title={listError} />}
				{!tree.length && !listError ? searchWarning || <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
					description={query ? searching || !profilesLoaded ? "搜索中…" : "没有匹配的连接、库或表" : "暂无 MySQL 连接"} /> : (
					<div ref={treeScrollRef} className="database-tree-scroll">
						{searchWarning}
						<Tree className="database-tree" blockNode showIcon motion={false} expandAction="click" treeData={tree} expandedKeys={visibleOpened}
							selectedKeys={selected ? [pathKey([selected.connectionId, selected.database, selected.table])] : []}
							onExpand={(keys, event) => {
								const key = String(event.node.key);
								if (query) {
									setSearchOpened(current => {
										const overrides = new Map(current?.overrides).set(key, event.expanded);
										if (event.expanded) {
											for (const child of event.node.children ?? []) overrides.delete(String(child.key));
										}
										return {...current, overrides};
									});
									return;
								}
								setOpened(keys);
								if (event.expanded) {
									const [id, database] = JSON.parse(key) as Path;
									void cache.load(id, database);
								}
							}}
							onSelect={(_, {node}) => {
								const [connectionId, database, table] = JSON.parse(String(node.key)) as Path;
								if (database && table) void addTableTab({connectionId, database, table});
							}} />
					</div>
				)}
			</ConnectionPanel>
			<section className="database-operations" aria-label="表操作区">
				<div className="database-workspace-tabs">
					<RequestTabBar tabs={descriptors} activeKey={activeKey} onSelect={setActiveKey} onClose={closeTabs}
						workspaceId={workspaceId} label="数据库工作区标签" />
					<DatabaseExportButton queue={exportQueue} />
					<Button type="text" size="small" icon={<MoreOutlined />} title="已关闭的查询控制台"
						aria-label="已关闭的查询控制台" aria-haspopup="dialog" disabled={Boolean(closingTabs)}
						onClick={() => setHistoryOpen(true)} />
				</div>
				{activeTab && !activeTab.definition && activeTab.previousProfile && <Alert type="warning" showIcon
					title="连接配置已被覆盖，当前标签保留旧数据。切换后会丢弃旧结果和未提交的表格修改。"
					action={<Button size="small" disabled={refreshing || !!listError} onClick={() => reconnect(activeTab)}>使用新连接</Button>} />}
				{workspaceLoadError && <Alert type="error" title="无法加载已打开的数据库标签" description={workspaceLoadError}
					action={<Button size="small" onClick={() => setRevision((value) => value + 1)}>重试</Button>} />}
				<div className="database-workspace-body" id={workspaceId} tabIndex={-1} role={activeKey ? "tabpanel" : undefined}
					aria-labelledby={activeKey ? requestTabId(activeKey) : undefined}>
					{!activeTab && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="在左侧选择表或新建查询" />}
					<DatabaseExportContext.Provider value={exportQueue}>
						{tabs.map((tab) => {
							const profile = (!tab.definition && tab.previousProfile) || profiles.find(({id}) => id === tab.connectionId);
							if (!profile) return null;
							const onPending = (value: boolean) => value ? dirtyTabs.current.add(tab.id) : dirtyTabs.current.delete(tab.id);
							const console = tab.console;
							return <div className="database-workspace-pane" hidden={tab.id !== activeKey} inert={closingTabs?.has(tab.id) || (!tab.definition && !!tab.previousProfile)} key={tab.session ?? tab.id}>
								{tab.definition ? <DatabaseDdlWorkspace connectionName={profile.name} definition={tab.definition} sourceSession={tab.sourceSession}
									sourceClosed={Boolean(tab.sourceSession && !tabs.some(({id, session}) => id === tab.sourceId && session === tab.sourceSession))} />
									: tab.table && tab.database ? <DatabaseTableWorkspace profile={profile}
									target={{connectionId: tab.connectionId, database: tab.database, table: tab.table}}
									session={tab.session} revisionKey={tab.revision} onPending={onPending} onDdl={(target) => void openTableDdl(tab, target)} />
									: console && <DatabaseQueryConsole profile={profile} session={tab.session} console={console} resume={tab.resume} initialSql={console.sql}
										initialDatabase={tab.database} onPending={onPending} draftError={drafts.errorFor(console)}
										onDraftChange={(draft) => {latestDraft.current.set(tab.id, draft); drafts.update(console, draft);}} onRetryDraft={() => void drafts.flush(console)}
										onDdl={(definition) => showDdl(tab, definition)} />}
							</div>;
						})}
					</DatabaseExportContext.Provider>
				</div>
			</section>
			{editor && <DatabaseConnectionModal profile={editor.profile} onClose={() => setEditor(undefined)} onSaved={saved} />}
			{ddl && <DatabaseDdlModal target={ddl} onClose={() => setDdl(undefined)} onChanged={() => refresh([ddl.connectionId, ddl.database, ddl.table])} />}
			<Modal open={active && Boolean(nameEntry)} title="重命名查询标签" okText="保存" cancelText="取消"
				onOk={() => void submitConsoleName()} onCancel={() => {if (!renaming) setNameEntry(undefined);}}
				confirmLoading={renaming} okButtonProps={{disabled: !nameEntry?.name.trim()}}
				afterOpenChange={(open) => {if (open) nameInput.current?.focus({cursor: "all"});}}>
				<Input ref={nameInput} aria-label="查询标签名称" value={nameEntry?.name ?? ""} maxLength={databaseConsoleNameLimit}
					disabled={renaming} onChange={(event) => setNameEntry((entry) => entry && {...entry, name: event.target.value})}
					onPressEnter={(event) => {if (!event.nativeEvent.isComposing) void submitConsoleName();}} />
			</Modal>
			{active && historyOpen && <DatabaseConsoleHistory onClose={() => setHistoryOpen(false)}
				onRestore={(id) => openConsole(() => manager.reopenConsole(id))} />}
		</div>
	);
}
