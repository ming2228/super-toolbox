import ProjectAudit from "./ProjectAudit";
import {isLocalRunnerService} from "../http/serviceContext";
import {useLocation} from "react-router-dom";
import ConnectionShares from "./ConnectionShares";
import RecoveryKeyButton from "./RecoveryKeyButton";
import {useEffect, useState} from "react";
import {Alert, App, Button, Drawer, Flex, Input, Popconfirm, Spin, Table, Tabs, Tag, Typography} from "antd";
import {LockOutlined, PlusOutlined, ReloadOutlined, UserAddOutlined} from "@ant-design/icons";
import {changeAccount, getAccounts, type Account, type Grant, type ProjectLevel, type Role, type RoleItem, type Snapshot} from "../http/accounts";
import {canGrant, grantedItems, isBelow} from "./accountOptions";
import AccountEditor, {type Editor, featureTitle, projectLevels} from "./AccountEditor";

type AccountRow = Account & {children?: AccountRow[]};

function userTree(users: Account[]) {
	const rows = new Map<string, AccountRow>(users.map(user => [user.id, {...user}]));
	const roots: AccountRow[] = [];
	for (const row of rows.values()) {
		const parent = row.parentId && rows.get(row.parentId);
		if (parent) (parent.children ??= []).push(row);
		else roots.push(row);
	}
	return roots;
}

const statusTags = {
	active: <Tag color="success">正常</Tag>,
	disabled: <Tag>已禁用</Tag>,
	frozen: <Tag color="warning">已冻结</Tag>,
	orphan: <Tag color="orange">待调配</Tag>,
	deleted: <Tag color="error">已删除</Tag>
};

function permissions(items: RoleItem[], delegableLevel?: ProjectLevel | null) {
	if (!items.length) return <Typography.Text type="secondary">无额外功能权限</Typography.Text>;
	return <Flex wrap gap={4}>{items.map(({feature, delegate, level}) =>
		<Tag key={feature} color={delegate ? "blue" : undefined}>
			{featureTitle(feature)}{feature === "project-runner" && level && " · " + projectLevels[level]}
			{delegate && (feature === "project-runner" && delegableLevel === "query" && level === "full"
				? " · 仅可转授查询权限" : " · 可转授")}
		</Tag>)}</Flex>;
}

export default function AccountsPage() {
	const target = useLocation().state?.share;
	const {message, modal} = App.useApp();
	const [snapshot, setSnapshot] = useState<Snapshot>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [editor, setEditor] = useState<Editor>();
	const [detail, setDetail] = useState<string>();
	const [search, setSearch] = useState("");

	useEffect(() => {
		let cancelled = false;
		getAccounts().then(data => {
			if (!cancelled) setSnapshot(data);
		}).catch(err => {
			if (!cancelled) setError(err.message);
		});
		return () => { cancelled = true; };
	}, []);

	async function run(body?: Record<string, unknown>) {
		if (busy) return;
		setBusy(true);
		try {
			setSnapshot(await (body ? changeAccount(body) : getAccounts()));
			setEditor(undefined);
			setError("");
			if (body?.action === "password") window.dispatchEvent(new CustomEvent("accounts-password-changed", {detail: {hasPassword: !!body.password}}));
			if (body) void message.success("已保存");
		} catch (err) {
			const description = err instanceof Error ? err.message : "操作失败";
			if (snapshot) void message.error(description);
			else setError(description);
		} finally {
			setBusy(false);
		}
	}

	if (!snapshot) return error ? <Alert type="error" title={error}
		action={<Button loading={busy} onClick={() => run()}>重试</Button>} /> : <Spin />;

	const {users, grants, roles} = snapshot;
	const localRoot = snapshot.me === "root" && isLocalRunnerService();
	const accounts = new Map(users.map(user => [user.id, user]));
	const me = accounts.get(snapshot.me)!;
	const selected = detail && accounts.get(detail);
	const myRoles = roles.filter(role => role.ownerId === me.id);
	const assignableRoles = myRoles.filter(role => canGrant(me, role.items));
	const username = (id: string) => accounts.get(id)?.username ?? snapshot?.names?.[id] ?? `上级（${id}）`;
	const live = users.filter(user => !user.deleted);
	const trash = users.filter(user => user.deleted);
	const pending = live.filter(user => user.status === "frozen" || user.status === "orphan");
	const allScope = "所有下级（含未来下级）";

	function grantTable(rows: Grant[]) {
		return <Table<Grant> rowKey="id" size="small" dataSource={rows} pagination={false}
			scroll={{x: 580}} locale={{emptyText: "暂无授权记录"}} columns={[
				{title: "授权人", dataIndex: "by", render: username},
				{title: "授权范围", render: (_, g) => g.to === null ? allScope : username(g.to)},
				{title: "授权内容", render: (_, g) => {
					const role = roles.find(r => r.id === g.roleId);
					if (role) return <Flex vertical gap={4}>角色 · {role.name}{permissions(grantedItems(role.items, g))}</Flex>;
					return g.feature ? permissions(grantedItems([{feature: g.feature, level: g.level, delegate: !!g.delegate}], g)) : "角色已不可见";
				}},
				{title: "操作", width: 80, render: (_, g) => g.by === me.id &&
					<Popconfirm title={g.to === null ? "撤销对所有下级的此项授权？" : "撤销此项授权？"}
						description="依赖这项授权的转授权也可能失效。" okText="撤销" cancelText="取消"
						onConfirm={() => run({action: "revoke", id: g.id})}>
						<Button danger size="small" type="link">撤销</Button>
					</Popconfirm>}
			]} />;
	}

	function actions(user: Account) {
		const {id, disabled, deleted, status, username: name} = user;
		if (id === me.id) return <Tag>我</Tag>;
		const toggle = disabled ? "启用" : "禁用";
		if (deleted) return <Flex wrap>
			<Button type="link" size="small" onClick={() => run({action: "restore", id})}>恢复</Button>
			<Popconfirm title={`确定要永久删除「${name}」？`} okText="继续" cancelText="取消"
				onConfirm={() => { modal.confirm({
					title: "再次确认永久删除", content: `「${name}」及其个人数据将被永久删除，无法恢复。直属下级将进入待调配状态。`,
					okText: "永久删除", okType: "danger", cancelText: "取消",
					onOk: () => run({action: "purge", id})
				}); }}>
				<Button type="link" size="small" danger>永久删除</Button>
			</Popconfirm>
		</Flex>;
		return <Flex wrap>
			{status === "active" && <Button type="link" size="small"
				onClick={() => setEditor({action: "grant", user})}>授权</Button>}
			{status === "active" && isBelow(user, me.id, accounts) && <Button type="link" size="small"
				onClick={() => setEditor({action: "resetPassword", user})}>重置密码</Button>}
			<Button type="link" size="small" onClick={() => setEditor({action: "move", user})}>调整上级</Button>
			<Popconfirm title={`确认${toggle}「${name}」？`} okText={toggle} cancelText="取消"
				onConfirm={() => run({action: disabled ? "enable" : "disable", id})}>
				<Button type="link" size="small">{toggle}</Button>
			</Popconfirm>
			<Popconfirm title={`将「${name}」移至回收站？`} description="所有下级将被冻结。恢复账号或调整下级归属后可解除冻结。"
				okText="移至回收站" cancelText="取消" onConfirm={() => run({action: "delete", id})}>
				<Button type="link" size="small" danger>删除</Button>
			</Popconfirm>
		</Flex>;
	}

	function userTable(rows: AccountRow[]) {
		return <Table<AccountRow> rowKey="id" size="small" dataSource={rows} scroll={{x: 760}}
			expandable={{defaultExpandAllRows: true}} pagination={false} locale={{emptyText: "暂无用户"}}
			columns={[
				{title: "用户名", dataIndex: "username"},
				{title: "上级", render: (_, user) => user.parentId ? username(user.parentId)
					: user.custodianId ? `上级已永久删除（由 ${username(user.custodianId)} 管理）` : "—"},
				{title: "状态", render: (_, user) => statusTags[user.status]},
				{title: "功能权限", render: (_, user) => <Button type="link" size="small"
					onClick={() => setDetail(user.id)}>{user.features.length} 项 · 查看来源</Button>},
				{title: "操作", width: 250, render: (_, user) => actions(user)}
			]} />;
	}

	const roleList = <Flex vertical gap={12}>
		<Flex justify="space-between" align="center" wrap gap={8}>
			<Typography.Text type="secondary">同一用户可绑定多个角色。修改模板会同步更新已绑定用户的权限。</Typography.Text>
			<Button icon={<PlusOutlined />} onClick={() => setEditor({action: "saveRole"})}>新建角色</Button>
		</Flex>
		<Table<Role> rowKey="id" size="small" dataSource={myRoles} pagination={false}
			locale={{emptyText: "暂无角色模板"}} scroll={{x: 620}} columns={[
				{title: "名称", dataIndex: "name"},
				{title: "功能", render: (_, role) => permissions(role.items)},
				{title: "绑定数", render: (_, role) => grants.filter(g => g.roleId === role.id).length},
				{title: "操作", width: 170, render: (_, role) => <Flex>
					<Button type="link" size="small" disabled={!assignableRoles.includes(role)}
						title={assignableRoles.includes(role) ? undefined : "角色权限超出可转授范围，请先编辑角色"}
						onClick={() => setEditor({action: "grant", role})}>绑定</Button>
					<Button type="link" size="small" onClick={() => setEditor({action: "saveRole", role})}>编辑</Button>
					<Popconfirm title="删除角色及其绑定？" okText="删除" cancelText="取消"
						onConfirm={() => run({action: "deleteRole", id: role.id})}>
						<Button type="link" size="small" danger>删除</Button>
					</Popconfirm>
				</Flex>}
			]} />
	</Flex>;

	return <Flex vertical gap={12} style={{padding: 16, flex: 1, minHeight: 0, minWidth: 0, overflow: "auto"}}>
		<Flex align="center" justify="space-between" gap={8} wrap>
			<Typography.Title level={4} style={{margin: 0}}>用户与权限</Typography.Title>
			<Flex gap={8} wrap>
				<Button icon={<ReloadOutlined />} loading={busy} onClick={() => run()}>刷新</Button>
				<Button icon={<LockOutlined />} onClick={() => setEditor({action: "password"})}>我的密码</Button>
				<RecoveryKeyButton />
				<Button onClick={() => setEditor({action: "grant"})}>功能授权</Button>
				<Button type="primary" icon={<UserAddOutlined />} onClick={() => setEditor({action: "create"})}>创建下级</Button>
			</Flex>
		</Flex>
		<Typography.Text type="secondary">普通工具默认开放。项目运行和 MCP 设置需要授权。Git、服务端设置和局域网共享仅限 root 使用。</Typography.Text>
		<Spin spinning={busy}>
			<Tabs defaultActiveKey={target ? "shares" : "users"} items={[
				{key: "users", label: `用户层级 (${live.length})`, children: <Flex vertical gap={12}>
					<Input allowClear style={{maxWidth: 320}} placeholder="搜索用户名" value={search}
						onChange={e => setSearch(e.target.value)} />
					{userTable(search.trim() ? live.filter(u => u.username.toLowerCase().includes(search.trim().toLowerCase())) : userTree(live))}
				</Flex>},
				{key: "pending", label: `冻结与待调配 (${pending.length})`, children: <Flex vertical gap={12}>
					<Alert showIcon type="info" title="上级已永久删除的账号必须重新分配上级。其他冻结账号可恢复上级，或调整至正常上级。" />
					{userTable(pending)}
				</Flex>},
				{key: "roles", label: "角色模板", children: roleList},
				{key: "shares", label: "数据共享", children: <ConnectionShares snapshot={snapshot} initial={target}
					busy={busy} run={run} />},
				...(localRoot ? [{key: "projects", label: "项目操作记录", children: <ProjectAudit snapshot={snapshot} />}] : []),
				{key: "grants", label: "授权记录", children: grantTable(grants)},
				{key: "trash", label: `回收站 (${trash.length})`, children: userTable(trash)}
			]} />
		</Spin>
		{editor && <AccountEditor snapshot={snapshot} editor={editor} me={me} accounts={accounts} roles={assignableRoles}
			busy={busy} onSave={run} onClose={() => !busy && setEditor(undefined)} />}
		{selected && <Drawer open size={760} title={`${selected.username} · 权限详情`} onClose={() => setDetail(undefined)}>
			<Flex vertical gap={12}>
				<Typography.Text strong>当前生效的功能</Typography.Text>
				{permissions(selected.features.map(feature => ({feature, delegate: selected.delegable.includes(feature),
					level: feature === "project-runner" ? selected.projectLevel ?? undefined : undefined})), selected.delegableProjectLevel)}
				{selected.id === "root" ? <Typography.Text>root 默认拥有全部功能。</Typography.Text> : <>
					<Typography.Text strong>相关授权记录</Typography.Text>
					<Typography.Text type="secondary">记录可能因层级、用户状态或转授权资格变化而失效。</Typography.Text>
					{grantTable(grants.filter(g => g.to === selected.id || (g.to === null &&
						(!accounts.has(g.by) || isBelow(selected, g.by, accounts)))))}
				</>}
			</Flex>
		</Drawer>}
	</Flex>;
}
