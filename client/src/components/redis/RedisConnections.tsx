import {useConnectionSharing, sharedName} from "../../pages/connectionSharing";
import {useCallback, useRef, useState} from "react";
import {Button, Dropdown, Empty, Popconfirm} from "antd";
import {DatabaseOutlined, DeleteOutlined, EditOutlined, InfoCircleOutlined, LoadingOutlined} from "@ant-design/icons";
import {ActionButton, ConnectionPanel, PanelSearch} from "../PanelControls.tsx";
import redis from "../../http/redis.ts";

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
	entries: Record<string, Entry>;
	refreshing: boolean;
	loadOverview: (id: string) => void;
	onSelect: (id: string) => void;
	onInfo: (id: string) => void;
	onEdit: (connection?: RedisTool.Connection) => void;
	onDelete: (id: string) => Promise<void>;
	onBatch: () => void;
	onRefresh: () => void;
};

export default function RedisConnections({
	connections, activeId, entries, refreshing, loadOverview,
	onSelect, onInfo, onEdit, onDelete, onBatch, onRefresh
}: Props) {
	const share = useConnectionSharing("redis");
	const [filter, setFilter] = useState("");
	const [removing, setRemoving] = useState<RedisTool.Connection>();
	const query = filter.trim().toLowerCase();

	const rows = connections.flatMap(item => {
		const {id, host, port, name} = item;
		const address = `${host}:${port}`;
		if (query && !`${name} ${address}`.toLowerCase().includes(query)) return [];
		const entry = entries[id];
		return [<div key={id} className="redis-connection-row">
			<Dropdown trigger={["contextMenu"]} menu={{onClick: ({domEvent}) => domEvent.stopPropagation(), items: [
				{key: "info", label: "服务信息", icon: <InfoCircleOutlined />, onClick: () => onInfo(id)},
				share.menuItem(item),
				share.received(item) ? null : {key: "edit", label: "编辑连接", icon: <EditOutlined />, onClick: () => onEdit(item)},
				share.received(item) ? null : {key: "delete", label: "删除连接", icon: <DeleteOutlined />, danger: true, onClick: () => setRemoving(item)}
			]}}>
				<Button type={activeId === id ? "primary" : "text"} block className="redis-connection-name"
					aria-pressed={activeId === id} title={address} onClick={() => onSelect(id)}>
					{entry?.loading ? <LoadingOutlined /> : <DatabaseOutlined />}
					<Popconfirm title={`删除连接「${name}」？`} trigger={[]} open={removing === item}
						okButtonProps={{danger: true}} onPopupClick={event => event.stopPropagation()}
						onOpenChange={open => {if (!open) setRemoving(undefined);}} onConfirm={() => onDelete(id)}>
						<span>{sharedName(item)}</span>
					</Popconfirm>
				</Button>
			</Dropdown>
			{entry?.error && <Button type="link" size="small" danger title={entry.error}
				onClick={() => loadOverview(id)}>重试</Button>}
		</div>];
	});

	return <ConnectionPanel className="redis-connections" title="Redis 连接" actions={<>
		<ActionButton action="refresh" label="刷新连接" loading={refreshing} onClick={onRefresh} />
		<ActionButton action="batch" label="批量操作" onClick={onBatch} />
		<ActionButton action="add" label="新建连接" onClick={() => onEdit()} />
	</>} search={<PanelSearch placeholder="搜索连接或地址" aria-label="搜索 Redis 连接"
		value={filter} onChange={event => setFilter(event.target.value)} />}>
		<div className="redis-panel-scroll">
			{rows.length ? rows : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query ? "没有匹配的连接" : "暂无 Redis 连接"} />}
		</div>
	</ConnectionPanel>;
}
