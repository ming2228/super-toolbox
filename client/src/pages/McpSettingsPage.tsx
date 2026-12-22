import {useCallback, useEffect, useRef, useState} from "react";
import {QuestionCircleOutlined, CopyOutlined, DeleteOutlined, PlusOutlined, SettingOutlined} from "@ant-design/icons";
import {
	Alert, Button, Card, Empty, Flex, Form, Input, Modal, Popconfirm, Space,
	Spin, Switch, Table, Tree, Typography, message
} from "antd";
import type {TableColumnsType} from "antd";
import type {DataNode, TreeProps} from "antd/es/tree";
import McpConnection from "./McpConnection.tsx";
import mcp, {type McpSettings} from "../http/mcpSettings.ts";
import {keyPermissions} from "./mcpKeyPermissions.ts";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import {copyToClipboard} from "../utils/utils.ts";
import {MCP_PERMISSIONS, type McpKeyInfo, type McpPermission} from "../../../shared/mcpPermissions.ts";
import "./McpSettingsPage.css";

const {Text} = Typography;
const defaultPermissions: McpPermission[] = ["strings", "redis.read", "logs.read", "http.read"];
const allPermissionsKey = "all-permissions";
const permissionCategories = new Map([
	["redis", {title: "Redis", labelPrefix: "Redis "}],
	["http", {title: "HTTP 客户端", labelPrefix: "HTTP "}],
	["database", {title: "数据库", labelPrefix: "数据库"}]
]);
const databasePermissionTitles = new Map<McpPermission, string>([
	["database.read", "select"],
	["database.insert", "insert"],
	["database.update", "update"],
	["database.delete", "delete"],
	["database.drop", "drop"]
]);

function buildPermissionRoot() {
	const children: DataNode[] = [];
	const groups = new Map<string, DataNode[]>();
	for (const {value, label} of MCP_PERMISSIONS) {
		if (value.startsWith("project.")) continue;
		const prefix = value.split(".")[0]!;
		const category = permissionCategories.get(prefix);
		if (!category) {
			children.push({key: value, title: label});
			continue;
		}

		let group = groups.get(prefix);
		if (!group) {
			group = [];
			groups.set(prefix, group);
			children.push({key: `permission-group:${prefix}`, title: category.title, children: group});
		}
		const shortLabel = label.startsWith(category.labelPrefix) ? label.slice(category.labelPrefix.length) : label;
		group.push({key: value, title: databasePermissionTitles.get(value) ?? shortLabel});
	}
	return {key: allPermissionsKey, title: "全部权限", children};
}

const permissionRoot = buildPermissionRoot();
// Keep execution access outside the select-all subtree.
const projectNodes = MCP_PERMISSIONS.filter(({value}) => value.startsWith("project."))
	.map(({value, label}) => ({key: value, title: label}));
const editorTree = [{...permissionRoot, title: "常规权限"}, ...projectNodes];

function grantedPermissionNodes(nodes: DataNode[], granted: ReadonlySet<DataNode["key"]>): DataNode[] {
	return nodes.flatMap((node) => {
		if (!node.children) return granted.has(node.key) ? [node] : [];
		const children = grantedPermissionNodes(node.children, granted);
		return children.length ? [{...node, children}] : [];
	});
}

function GrantedPermissionTree({name, permissions}: Pick<McpKeyInfo, "name" | "permissions">) {
	const granted = new Set(permissions);
	if (!granted.size) return <Text type="secondary">无权限</Text>;

	const isFullAccess = granted.size === MCP_PERMISSIONS.length;
	const treeData = isFullAccess ? [{...permissionRoot, children: [...permissionRoot.children, ...projectNodes]}] : [{
		...permissionRoot,
		title: `已授权权限（${granted.size} 项）`,
		children: grantedPermissionNodes([...permissionRoot.children, ...projectNodes], granted)
	}];
	return <Tree className="mcp-settings-permissions" aria-label={`${name} 的已授权权限`}
		selectable={false} showLine defaultExpandedKeys={[allPermissionsKey]} treeData={treeData} />;
}

function checkedPermissions(checked: Parameters<NonNullable<TreeProps["onCheck"]>>[0]): McpPermission[] {
	const keys = new Set(Array.isArray(checked) ? checked : checked.checked);
	return MCP_PERMISSIONS.map(({value}) => value).filter((value) => keys.has(value));
}

type KeyValues = {name: string; permissions: McpPermission[]};

export default function McpSettingsPage() {
	const active = useKeepAliveActive();
	const [access, setAccess] = useState<"loading" | "error" | "ready">("loading");
	const [settings, setSettings] = useState<McpSettings | null>(null);
	const readVersion = useRef(0);
	const previousPermissions = useRef("");
	const accessVersion = useRef(0);
	const [busy, setBusy] = useState("");
	const [exampleOpen, setExampleOpen] = useState(false);
	const [permissionDetailsId, setPermissionDetailsId] = useState<string | null>(null);
	const [keyEditor, setKeyEditor] = useState<"create" | McpKeyInfo | null>(null);
	const [createdToken, setCreatedToken] = useState<string | null>(null);
	const [keyForm] = Form.useForm<KeyValues>();

	const clearSettings = useCallback(() => {
		accessVersion.current += 1;
		setSettings(null);
		setExampleOpen(false);
		setPermissionDetailsId(null);
		setKeyEditor(null);
		setCreatedToken(null);
	}, []);

	const refresh = useCallback(async () => {
		const version = ++readVersion.current;
		const result = await mcp.get();
		if (version !== readVersion.current) return;
		if (result.success && result.result) {
			const data = result.result;
			const permissions = [...data.allowedPermissions].sort().join(",");
			if (previousPermissions.current !== permissions) setKeyEditor(null);
			previousPermissions.current = permissions;
			setSettings(data);
			setAccess("ready");
			return;
		}

		clearSettings();
		setAccess("error");
	}, [clearSettings]);

	useEffect(() => {
		if (!active) return;
		const reload = () => void refresh();
		reload();
		window.addEventListener("focus", reload);
		window.addEventListener("node-tools-mcp-changed", reload);
		return () => {
			readVersion.current += 1;
			accessVersion.current += 1;
			window.removeEventListener("focus", reload);
			window.removeEventListener("node-tools-mcp-changed", reload);
		};
	}, [active, refresh]);

	useEffect(() => {
		if (!active) {
			setExampleOpen(false);
			setCreatedToken(null);
			setPermissionDetailsId(null);
		}
	}, [active]);

	const copy = async (text: string, label: string) => {
		try {
			await copyToClipboard(text);
			message.success(`已复制${label}`);
		} catch {
			message.error("复制失败");
		}
	};

	const apply = async <T,>(id: string, run: () => Promise<AppClient.Result<T>>, onSuccess: (value: T) => void | Promise<void>) => {
		if (!settings || busy) return;
		const version = accessVersion.current;
		setBusy(id);
		try {
			const result = await run();
			if (version !== accessVersion.current) return;
			if (result.success) {
				readVersion.current += 1;
				await onSuccess(result.result);
			} else {
				if (result.code === 403) void refresh();
				message.error(result.message || "操作失败");
			}
		} finally {
			setBusy("");
		}
	};

	const allowed = settings?.allowedPermissions ?? [];
	const availableTree = grantedPermissionNodes(editorTree, new Set(allowed));
	const editingKey = keyEditor && keyEditor !== "create" ? settings?.keys.find(key => key.id === keyEditor.id) : undefined;
	const dormant = (permissions: McpPermission[]) => MCP_PERMISSIONS
		.filter(({value}) => permissions.includes(value) && !allowed.includes(value))
		.map(({label}) => label);
	const retained = dormant(editingKey?.permissions ?? []);

	const openKeyEditor = (key?: McpKeyInfo) => {
		keyForm.setFieldsValue({name: key?.name ?? "", permissions: keyPermissions(allowed, key?.permissions ?? defaultPermissions)});
		setKeyEditor(key ?? "create");
	};

	const submitKey = (values: KeyValues) => {
		if (!keyEditor || !settings) return;
		const permissions = keyPermissions(allowed, values.permissions, editingKey?.permissions);
		if (!permissions.length) {
			message.warning("请重新选择当前账号可用的权限");
			return;
		}
		if (keyEditor === "create") {
			void apply("create", () => mcp.createKey({...values, permissions}), ({key, token}) => {
				setSettings((current) => current && {...current, keys: [key, ...current.keys]});
				setKeyEditor(null);
				setCreatedToken(token);
			});
			return;
		}
		const {id} = keyEditor;
		void apply(`permissions:${id}`, () => mcp.updateKey(id, {permissions}), () => {
			setSettings((current) => current && {...current, keys: current.keys.map((row) =>
				row.id === id ? {...row, permissions} : row)});
			setKeyEditor(null);
			message.success("已更新 MCP 权限");
		});
	};

	const changeKeyState = (key: McpKeyInfo, enabled: boolean) => {
		void apply(key.id, () => mcp.updateKey(key.id, {enabled}), () => {
			setSettings((current) => current && {...current, keys: current.keys.map((row) =>
				row.id === key.id ? {...row, enabled} : row)});
			message.success(enabled ? "已启用密钥" : "已禁用密钥");
		});
	};

	const deleteKey = (id: string) => {
		void apply(id, () => mcp.deleteKey(id), () => {
			setSettings((current) => current && {...current, keys: current.keys.filter((key) => key.id !== id)});
			message.success("已删除密钥");
		});
	};

	const permissionDetails = settings?.keys.find(({id}) => id === permissionDetailsId);
	const columns: TableColumnsType<McpKeyInfo> = [
		{title: "名称", dataIndex: "name", width: 180},
		{title: "密钥", dataIndex: "hint", width: 156, render: (hint: string) => <Text code>{hint}</Text>},
		{title: "权限", dataIndex: "permissions", render: (permissions: McpPermission[], key) => (
			<Space size={8}>
				<Text>{permissions.length} 项</Text>
				{dormant(permissions).length > 0 && <Text type="warning">部分权限暂停使用</Text>}
				<Button type="link" size="small" aria-haspopup="dialog" aria-label={`查看详情 · ${key.name}`}
					onClick={() => setPermissionDetailsId(key.id)}>查看详情</Button>
			</Space>
		)},
		{title: "状态", dataIndex: "enabled", width: 86, render: (enabled: boolean, key) => (
			<Switch checked={enabled} checkedChildren="启用" unCheckedChildren="禁用" aria-label={`${key.name} 启用状态`}
				disabled={Boolean(busy) || (!enabled && key.permissions.includes("project.debug") && !allowed.includes("project.debug"))}
				loading={busy === key.id}
				onChange={(value) => changeKeyState(key, value)} />
		)},
		{title: "创建时间", dataIndex: "createdAt", width: 184, render: (time: number) =>
			new Date(time * 1000).toLocaleString("zh-CN", {hour12: false})},
		{title: "操作", key: "actions", width: 128, render: (_, key) => (
			<Space size={4}>
				<Button type="text" size="small" icon={<SettingOutlined />} aria-label={`设置权限 ${key.name}`}
					disabled={Boolean(busy) || !availableTree.length} onClick={() => openKeyEditor(key)}>设置</Button>
				<Popconfirm title={`删除「${key.name}」密钥？`} okText="删除" cancelText="取消"
					okButtonProps={{danger: true}} onConfirm={() => deleteKey(key.id)}>
					<Button type="text" danger size="small" icon={<DeleteOutlined />} disabled={Boolean(busy)}>删除</Button>
				</Popconfirm>
			</Space>
		)}
	];

	return (
		<div className="mcp-settings-page">
			{!settings ? (
				<Card className="mcp-settings-status" title="MCP 设置">
					{access === "loading" ? <Spin /> : (
						<Flex vertical align="start" gap={12}>
							<Alert type="error" showIcon title="无法读取 MCP 设置" />
							<Button onClick={() => void refresh()}>重试</Button>
						</Flex>
					)}
				</Card>
			) : (
				<Flex vertical gap={16}>
					<Card title="MCP 密钥" extra={
						<Space wrap>
							<Button type="primary" icon={<PlusOutlined />} disabled={Boolean(busy) || !availableTree.length}
								onClick={() => openKeyEditor()}>添加密钥</Button>
							<Button icon={<QuestionCircleOutlined />} onClick={() => setExampleOpen(true)}>使用示例</Button>
						</Space>
					}>
						{!availableTree.length && <Alert type="info" showIcon title="当前账号没有可授予密钥的工具权限，请联系上级授权。" />}
						<Table className="mcp-settings-key-table" size="small" bordered rowKey="id" columns={columns} dataSource={settings.keys}
							scroll={{x: 980}} pagination={{pageSize: 10, hideOnSinglePage: true}}
							locale={{emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无 MCP 密钥" />}} />
					</Card>
					{exampleOpen && active && <Modal title="MCP 使用示例" open width={640} footer={null}
						onCancel={() => setExampleOpen(false)}>
						<McpConnection addresses={settings.addresses} />
					</Modal>}
				</Flex>
			)}

			<Modal title={permissionDetails && `权限详情 · ${permissionDetails.name}`}
				open={active && Boolean(permissionDetails)} destroyOnHidden footer={null}
				onCancel={() => setPermissionDetailsId(null)}>
				{permissionDetails && dormant(permissionDetails.permissions).length > 0 &&
					<Alert type="warning" title={`账号权限恢复前不可用：${dormant(permissionDetails.permissions).join("、")}`} />}
				{permissionDetails && <GrantedPermissionTree name={permissionDetails.name} permissions={permissionDetails.permissions} />}
			</Modal>

			<Modal title={!keyEditor || keyEditor === "create" ? "添加 MCP 密钥" : `设置权限 · ${keyEditor.name}`}
				open={active && (keyEditor === "create" || Boolean(editingKey))} destroyOnHidden
				onCancel={() => setKeyEditor(null)} onOk={() => keyForm.submit()}
				okText={keyEditor === "create" ? "创建" : "保存"} cancelText="取消"
				confirmLoading={busy === "create" || busy.startsWith("permissions:")}>
				<Form form={keyForm} layout="vertical" onFinish={submitKey}>
					{keyEditor === "create" && (
						<Form.Item name="name" label="名称" rules={[{required: true, whitespace: true, max: 80}]}>
							<Input autoComplete="off" maxLength={80} />
						</Form.Item>
					)}
					{retained.length > 0 && <Alert type="info" title={`以下权限已暂停，保存时将保留：${retained.join("、")}`} />}
					{allowed.some(p => p.startsWith("project.")) && <Alert type="warning" showIcon title="项目权限受所属账号限制。查询可读取源码和调试现场，完整权限还可编辑配置和执行代码。请仅授权可信客户端。" />}
					<Form.Item name="permissions" label="权限" valuePropName="checkedKeys" trigger="onCheck"
						getValueFromEvent={checkedPermissions} validateTrigger="onCheck"
						rules={retained.length ? [] : [{type: "array", min: 1, required: true, message: "至少选择一项权限"}]}>
						<Tree className="mcp-settings-permissions" aria-label="MCP 权限" checkable selectable={false}
							showLine defaultExpandedKeys={[allPermissionsKey]} treeData={availableTree} />
					</Form.Item>
				</Form>
			</Modal>

			{active && createdToken && (
				<Modal title="MCP 密钥已创建" open onCancel={() => setCreatedToken(null)}
					footer={<Button type="primary" onClick={() => setCreatedToken(null)}>完成</Button>}>
					<Flex vertical gap={12}>
						<Text>密钥仅在创建时显示，请复制并妥善保存。</Text>
						<Space.Compact block>
							<Input aria-label="完整 MCP 密钥" readOnly value={createdToken} />
							<Button icon={<CopyOutlined />} onClick={() => void copy(createdToken, "密钥")}>复制密钥</Button>
						</Space.Compact>
					</Flex>
				</Modal>
			)}
		</div>
	);
}
