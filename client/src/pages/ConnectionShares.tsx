import {useState} from "react";
import {Alert, Button, Checkbox, Flex, Input, Popconfirm, Radio, Table, Tabs, Tag, Tree, Typography} from "antd";
import type {ResourceShare, Snapshot} from "../http/accounts";
import {shareRecipients} from "./accountOptions";
import {canShare} from "./connectionSharing";
import {revoke, type Change, type Recipient, type Resource} from "./shareChanges";
import {ChangeSummary, ShareResourceTree, tools, useConnections} from "./ShareResourceTree";

type Props = {
	snapshot: Snapshot;
	initial?: Resource;
	busy: boolean;
	run: (body: Record<string, unknown>) => Promise<void>;
};

type Node = Recipient & {id: string; name: string; children: Node[]};

function targets(snapshot: Snapshot, role: boolean) {
	const {roles, me} = snapshot;
	if (role) return roles.filter(r => r.ownerId === me).map<Node>(r => ({
		id: r.id, roleId: r.id, name: r.name, features: r.items.map(i => i.feature), children: []
	}));
	const users = shareRecipients(snapshot);
	const nodes = new Map<string, Node>();
	for (const user of users) {
		nodes.set(user.id, {id: user.id, to: user.id, name: user.username, features: user.features, children: []});
	}
	for (const user of users) {
		const node = nodes.get(user.id)!;
		const parent = nodes.get(user.parentId ?? "");
		parent?.children.push(node);
	}
	return [...nodes.values()];
}

export default function ConnectionShares({snapshot, initial, busy, run}: Props) {
	const {users, me, shares = []} = snapshot;
	const sent = shares.filter(s => s.by === me);
	const lists = useConnections(users.find(u => u.id === me)!.features);
	const [tab, setTab] = useState("manage");
	const [focus, setFocus] = useState(initial);
	const [role, setRole] = useState(false);
	const [selected, setSelected] = useState<string[]>([]);
	const [checked, setChecked] = useState<React.Key[]>([]);
	const [search, setSearch] = useState("");
	const [collapsed, setCollapsed] = useState<React.Key[]>([]);
	const [changes, setChanges] = useState<Change[]>([]);
	const [previous, setPrevious] = useState(snapshot);
	if (previous !== snapshot) {
		setPrevious(snapshot);
		setChanges([]);
		setChecked([]);
	}
	const nodes = targets(snapshot, role);
	const children = new Set(nodes.flatMap(n => n.children));
	const roots = nodes.filter(n => !children.has(n));
	const recipients = nodes.filter(n => selected.includes(n.id));
	function select(ids: string[]) {
		setSelected(ids);
		setChanges(changes.filter(c => ids.includes((c.roleId ?? c.to)!)));
	}
	function tree(rows: Node[]): import("antd").TreeDataNode[] {
		return rows.flatMap(n => {
			const children = tree(n.children);
			if (!children.length && !n.name.toLowerCase().includes(search.trim().toLowerCase())) return [];
			return [{key: n.id, title: <Checkbox aria-label={n.name} checked={selected.includes(n.id)}
				onChange={e => select(e.target.checked ? [...selected, n.id] : selected.filter(id => id !== n.id))}>
				{n.name}</Checkbox>, children}];
		});
	}
	const data = tree(roots);
	const changedResources = new Set(changes.map(c => (c.kind === "httpEditor" ? "http" : c.kind) + ":" + c.resourceId));
	const manage = <Flex vertical gap={12}>
		<Alert showIcon type="info" title="连接共享允许接收人操作数据，无法查看密码、私钥或修改连接配置。"
			description={role ? "角色共享随绑定生效，包含绑定到所有下级时的未来成员。" :
				"父子账号独立勾选。账号、权限或层级不符合条件时，共享冻结，条件恢复后自动生效。"} />
		<Flex gap={20} wrap>
			<Flex vertical gap={8} style={{flex: "1 1 240px", minWidth: 0}}>
				<Flex align="center" justify="space-between">
					<Radio.Group value={role} optionType="button" disabled={!!changes.length}
						options={[{label: "用户", value: false}, {label: "角色", value: true}]}
						onChange={e => { setRole(e.target.value); select([]); setSearch(""); setCollapsed([]); }} />
					<Typography.Text>已选 {recipients.length}</Typography.Text>
				</Flex>
				<Input allowClear placeholder={role ? "搜索我的角色" : "搜索下级用户"} value={search}
					onChange={e => { setSearch(e.target.value); setCollapsed([]); }} />
				<Flex wrap gap={6}>
					<Button size="small" onClick={() => select(nodes.map(n => n.id))}>{role ? "全选角色" : "选中全部下级"}</Button>
					<Button size="small" onClick={() => select([])}>清空选择</Button>
					{!role && <Button size="small" onClick={() => setCollapsed(collapsed.length ? [] : nodes.map(n => n.id))}>
						{collapsed.length ? "展开全部" : "收起全部"}</Button>}
				</Flex>
				{data.length ? <div style={{maxHeight: "38vh", overflow: "auto"}}>
					<Tree selectable={false} treeData={data} expandedKeys={nodes.map(n => n.id).filter(id => !collapsed.includes(id))}
						onExpand={(_, {expanded, node}) => setCollapsed(expanded ? collapsed.filter(k => k !== node.key) : [...collapsed, node.key])} />
				</div> : <Typography.Text type="secondary">{role ? "暂无匹配角色" : "暂无匹配的可用下级"}</Typography.Text>}
			</Flex>
			<Flex vertical gap={8} style={{flex: "3 1 450px", minWidth: 0}}>
				<Typography.Text strong>{recipients.length ? "共享资源" : "请先选择左侧的用户或角色"}</Typography.Text>
				<ShareResourceTree key={JSON.stringify(focus)} initial={focus} {...lists} sent={sent}
					recipients={recipients} changes={changes} onChange={setChanges} />
			</Flex>
		</Flex>
		<Flex gap={12} wrap align="center" justify="end">
			{changes.length > 0 && <Typography.Text type="secondary">取消选择对象将放弃该对象的修改</Typography.Text>}
			<Typography.Text>涉及 {changedResources.size} 个资源</Typography.Text>
			<ChangeSummary changes={changes} sent={sent} />
			<Button disabled={!changes.length} onClick={() => setChanges([])}>重置修改</Button>
			<Button type="primary" disabled={busy || lists.loading || !changes.length}
				onClick={() => run({action: "batchShares", changes})}>保存共享</Button>
		</Flex>
	</Flex>;

	function remove(rows: ResourceShare[], label: string) {
		return <Popconfirm title={"撤销 " + rows.length + " 条共享？"} description="依赖此来源的转共享也可能失效。"
			okText="撤销" cancelText="取消" onConfirm={() => run({action: "batchShares", changes: rows.map(revoke)})}>
			<Button danger type={label === "撤销" ? "link" : "default"} size="small" disabled={busy || !rows.length}>{label}</Button>
		</Popconfirm>;
	}
	function lookup({kind, resourceId}: ResourceShare) {
		if (kind === "http" || kind === "httpEditor") {
			const item = lists.resources.find(r => r.id === resourceId);
			return {
				type: kind === "http" ? "HTTP · 使用者" : "HTTP · 编辑者",
				name: item?.name ?? resourceId, canForward: item?.delegate, missing: false
			};
		}
		const list = lists.connections[kind];
		const item = list?.find(c => c.id === resourceId);
		return {type: tools[kind].name, name: item?.name ?? resourceId,
			canForward: item && canShare(item), missing: !!list && !item};
	}
	function records(out: boolean) {
		return <Flex vertical gap={8}>
			{out && <Flex>{remove(sent.filter(s => checked.includes(s.id)), "批量撤销 (" + checked.length + ")")}</Flex>}
			<Table<ResourceShare> size="small" rowKey="id" scroll={{x: 700}} pagination={false}
				rowSelection={out ? {selectedRowKeys: checked, onChange: setChecked} : undefined}
				dataSource={out ? sent : shares.filter(s => s.to === me)}
				locale={{emptyText: out ? "还没有发出共享" : "还没有收到共享"}}
				columns={[
					{title: "类型", render: (_, s) => lookup(s).type},
					{title: "资源", render: (_, s) => lookup(s).name},
					{title: out ? "接收对象" : "共享人", render: (_, s) => out ? s.toName : s.byName},
					{title: "来源", render: (_, s) => s.roleId ? "角色 · " + (s.roleName ?? s.roleId) : "直接共享"},
					{title: "转共享", render: (_, s) => s.delegate ? "允许" : "不允许"},
					{title: "状态", render: (_, s) => !s.active ? <><Tag>已冻结</Tag>{s.reason ?? "账号、权限或共享链失效"}</> :
						lookup(s).missing
							? <Tag color="warning">连接不可用</Tag> : <Tag color="success">生效中</Tag>},
					{title: "操作", render: (_, s) => out ? remove([s], "撤销") :
						s.active && s.delegate && lookup(s).canForward &&
						<Button type="link" size="small" onClick={() => { setFocus(s); setTab("manage"); }}>转共享</Button>}
				]} />
		</Flex>;
	}
	return <Tabs activeKey={tab} onChange={setTab} items={[
		{key: "manage", label: "共享管理", children: manage},
		{key: "received", label: "我收到的共享", children: records(false)},
		{key: "sent", label: "我发出的共享", children: records(true)}
	]} />;
}
