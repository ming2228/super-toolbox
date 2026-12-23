import {useConnectionSharing, sharedName} from "../../pages/connectionSharing";
import {useCallback, useEffect, useRef, useState, type Key} from "react";
import {Button, Dropdown, Empty, Popconfirm, Tree, type TreeDataNode} from "antd";
import {DatabaseOutlined, DeleteOutlined, EditOutlined, InfoCircleOutlined, LoadingOutlined} from "@ant-design/icons";
import {ActionButton, ConnectionPanel, PanelSearch} from "../PanelControls.tsx";
import redis from "../../http/redis.ts";
import {buildDbSelectOptions} from "../../utils/redisOverview.ts";

type Entry = {overview?: RedisTool.Overview; loading?: boolean; error?: string};

export function useRedisOverviews() {
	const [entries, setEntries] = useState<Record<string, Entry>>({});
	const requests = useRef(new Map<string, symbol>());
	const invalidate = useCallback((ids: string[]) => {
		for (const id of ids) requests.current.delete(id);
		setEntries(prev => {
			const next = {...prev};
			for (const id of ids) delete next[id];
			return next;
		});
	}, []);
	const loadOverview = useCallback(async (id: string) => {
		const request = Symbol();
		requests.current.set(id, request);
		setEntries(prev => ({...prev, [id]: {overview: prev[id]?.overview, loading: true}}));
		let entry: Entry;
		try {
			const res = await redis.getOverview(id);
			entry = res.code === 200 && res.result ? {overview: res.result} : {error: res.message || "加载失败"};
		} catch (error) {
			entry = {error: error instanceof Error ? error.message : "加载失败"};
		}
		if (requests.current.get(id) === request) {
			setEntries(prev => ({...prev, [id]: entry}));
		}
	}, []);
	return {entries, invalidate, loadOverview};
}

type Props = {
	connections: RedisTool.Connection[];
	activeId: string;
	selectedDb: number;
	preferences: Record<string, number>;
	entries: Record<string, Entry>;
	busy: boolean;
	refreshing: boolean;
	loadOverview: (id: string) => void;
	onSelect: (id: string, db: number) => void;
	onInfo: (id: string) => void;
	onEdit: (connection?: RedisTool.Connection) => void;
	onDelete: (id: string) => Promise<void>;
	onBatch: () => void;
	onRefresh: (opened: string[]) => void;
};

export default function RedisConnections({
	connections, activeId, selectedDb, preferences, entries, busy, refreshing, loadOverview,
	onSelect, onInfo, onEdit, onDelete, onBatch, onRefresh
}: Props) {
	const share = useConnectionSharing("redis");
	const [filter, setFilter] = useState("");
	const [opened, setOpened] = useState<Key[]>([]);
	const [removing, setRemoving] = useState<RedisTool.Connection>();
	const query = filter.trim().toLowerCase();

	useEffect(() => {
		if (activeId) setOpened(prev => prev.includes(activeId) ? prev : [...prev, activeId]);
	}, [activeId]);

	useEffect(() => {
		setOpened(prev => prev.filter(id => entries[String(id)]));
	}, [entries]);

	const tree = connections.flatMap((item): TreeDataNode[] => {
		const {id, host, port, name} = item;
		const address = `${host}:${port}`;
		if (query && !`${name} ${address}`.toLowerCase().includes(query)) return [];
		const entry = entries[id];
		const db = id === activeId ? selectedDb : preferences[id] ?? item.db ?? 0;
		const children: TreeDataNode[] = entry?.overview
			? buildDbSelectOptions(entry.overview, db).map(({value, label}) => ({
				key: `${id}::db:${value}`, isLeaf: true, disabled: busy,
				title: `DB ${label}`
			}))
			: entry?.error ? [{key: id + "::error", isLeaf: true, selectable: false,
				title: <Button type="link" size="small" danger title={entry.error}
					onClick={() => loadOverview(id)}>加载失败，重试</Button>}] : [];
		return [{
			key: id, isLeaf: false, selectable: false, children,
			title: <Dropdown trigger={["contextMenu"]} menu={{onClick: ({domEvent}) => domEvent.stopPropagation(), items: [
				{key: "info", label: "服务信息", icon: <InfoCircleOutlined />, onClick: () => onInfo(id)},
				share.menuItem(item),
				share.received(item) ? null : {key: "edit", label: "编辑连接", icon: <EditOutlined />, onClick: () => onEdit(item)},
				share.received(item) ? null : {key: "delete", label: "删除连接", icon: <DeleteOutlined />, danger: true, onClick: () => setRemoving(item)}
			]}}>
				<span className="redis-connection-name" title={address}>
					{entry?.loading ? <LoadingOutlined /> : <DatabaseOutlined />}
					<Popconfirm title={`删除连接「${name}」？`} trigger={[]} open={removing === item}
						okButtonProps={{danger: true}} onPopupClick={event => event.stopPropagation()}
						onOpenChange={open => {if (!open) setRemoving(undefined);}} onConfirm={() => onDelete(id)}>
						<span>{sharedName(item)}</span>
					</Popconfirm>
				</span>
			</Dropdown>
		}];
	});

	return <ConnectionPanel className="redis-connections" title="Redis 连接" actions={<>
		<ActionButton action="refresh" label="刷新连接" loading={refreshing} onClick={() => onRefresh(opened.map(String))} />
		<ActionButton action="batch" label="批量操作" onClick={onBatch} />
		<ActionButton action="add" label="新建连接" onClick={() => onEdit()} />
	</>} search={<PanelSearch placeholder="搜索连接或地址" aria-label="搜索 Redis 连接"
		value={filter} onChange={event => setFilter(event.target.value)} />}>
		<div className="redis-panel-scroll">
			{tree.length ? <Tree blockNode motion={false} expandAction="click" treeData={tree}
				expandedKeys={opened} onExpand={(keys, {node, expanded}) => {
					setOpened(keys);
					const id = String(node.key);
					if (expanded && (!entries[id] || entries[id].error || entries[id].overview?.keyspaceAvailable === false)) loadOverview(id);
				}} selectedKeys={[`${activeId}::db:${selectedDb}`]}
				onSelect={(_, {node}) => {
					const key = String(node.key);
					const split = key.lastIndexOf("::db:");
					if (split >= 0) onSelect(key.slice(0, split), Number(key.slice(split + 5)));
				}} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query ? "没有匹配的连接" : "暂无 Redis 连接"} />}
		</div>
	</ConnectionPanel>;
}
