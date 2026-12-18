import {useCallback, useEffect, useRef, useState} from "react";
import {CheckOutlined, CopyOutlined, DeleteOutlined, LockOutlined, PlusOutlined, SettingOutlined} from "@ant-design/icons";
import {
	Alert, Button, Card, Empty, Flex, Form, Input, Modal, Popconfirm, Select, Space,
	Spin, Switch, Table, Tree, Typography, message
} from "antd";
import type {TableColumnsType} from "antd";
import type {DataNode, TreeProps} from "antd/es/tree";
import VaultUnlockModal from "../components/VaultUnlockModal.tsx";
import mcp, {type McpLan, type McpSettings} from "../http/mcpSettings.ts";
import {isDesktopApp} from "../http/apiBase.ts";
import vault from "../http/vault.ts";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import {copyToClipboard} from "../utils/utils.ts";
import {notifyVaultStatusChanged, subscribeVaultStatusChanged} from "../utils/vaultStatusSync.ts";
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
const permissionTree = [permissionRoot];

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
	const treeData = isFullAccess ? permissionTree : [{
		...permissionRoot,
		title: `已授权权限（${granted.size} 项）`,
		children: grantedPermissionNodes(permissionRoot.children, granted)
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
	const [access, setAccess] = useState<"loading" | "locked" | "setup" | "error" | "ready">("loading");
	const [unlockOpen, setUnlockOpen] = useState(false);
	const [settings, setSettings] = useState<McpSettings | null>(null);
	const readVersion = useRef(0);
	const accessVersion = useRef(0);
	const [busy, setBusy] = useState("");
	const [address, setAddress] = useState("");
	const [lan, setLan] = useState<McpLan | null>(null);
	const [lanError, setLanError] = useState(false);
	const addresses = [...(settings?.addresses ?? []), ...(lan?.enabled ? lan.addresses : [])];
	const selectedAddress = addresses.includes(address) ? address : addresses[0];
	const [directoryDraft, setDirectoryDraft] = useState<string | null>(null);
	const [permissionDetailsId, setPermissionDetailsId] = useState<string | null>(null);
	const [keyEditor, setKeyEditor] = useState<"create" | McpKeyInfo | null>(null);
	const [createdToken, setCreatedToken] = useState<string | null>(null);
	const [keyForm] = Form.useForm<KeyValues>();

	const clearSettings = useCallback(() => {
		accessVersion.current += 1;
		setSettings(null);
		setAddress("");
		setLan(null);
		setLanError(false);
		setDirectoryDraft(null);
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
			setSettings(data);
			setAccess("ready");
			setUnlockOpen(false);
			return;
		}

		clearSettings();
		if (result.code !== 403) {
			setAccess("error");
			return;
		}
		const status = await vault.getStatus();
		if (version === readVersion.current) {
			setAccess(status.result?.userKeyEnabled === false ? "setup" : "locked");
		}
	}, [clearSettings]);

	useEffect(() => {
		if (!active) return;
		const reload = () => void refresh();
		reload();
		const unsubscribe = subscribeVaultStatusChanged(reload);
		window.addEventListener("focus", reload);
		window.addEventListener("node-tools-mcp-changed", reload);
		return () => {
			readVersion.current += 1;
			accessVersion.current += 1;
			unsubscribe();
			window.removeEventListener("focus", reload);
			window.removeEventListener("node-tools-mcp-changed", reload);
		};
	}, [active, refresh]);

	useEffect(() => {
		if (!active) {
			setCreatedToken(null);
			setPermissionDetailsId(null);
		}
	}, [active]);

	useEffect(() => {
		if (!active || !settings) return;
		const delay = Math.min(2_147_483_647, settings.vaultRemainingMs + 50);
		const timer = window.setTimeout(() => void refresh(), delay);
		return () => window.clearTimeout(timer);
	}, [active, settings, refresh]);

	useEffect(() => {
		if (!active || !settings || !isDesktopApp() || busy === "lan" || busy === "service") return;
		let cancelled = false;
		let timer: number | undefined;
		const load = async () => {
			const result = await mcp.getLan();
			if (cancelled) return;
			if (!result.success) {
				setLan(null);
				setLanError(true);
				return;
			}
			setLanError(false);
			setLan(result.result);
			if (result.result.serviceEnabled && result.result.enabled) {
				timer = window.setTimeout(load, result.result.addresses.length ? 15000 : 3000);
			}
		};
		void load();
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [active, settings, busy]);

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

	const lock = () => void apply("lock", vault.lock, () => {
		clearSettings();
		setAccess("locked");
		notifyVaultStatusChanged();
	});

	const openKeyEditor = (key?: McpKeyInfo) => {
		keyForm.setFieldsValue({name: key?.name ?? "", permissions: key?.permissions ?? defaultPermissions});
		setKeyEditor(key ?? "create");
	};

	const submitKey = (values: KeyValues) => {
		if (!keyEditor) return;
		if (keyEditor === "create") {
			void apply("create", () => mcp.createKey(values), ({key, token}) => {
				setSettings((current) => current && {...current, keys: [key, ...current.keys]});
				setKeyEditor(null);
				setCreatedToken(token);
			});
			return;
		}
		const {id} = keyEditor;
		void apply(`permissions:${id}`, () => mcp.updateKey(id, {permissions: values.permissions}), () => {
			setSettings((current) => current && {...current, keys: current.keys.map((row) =>
				row.id === id ? {...row, permissions: values.permissions} : row)});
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

	const paths = directoryDraft ?? settings?.logDirectories.map(({path}) => path).join("\n") ?? "";
	const saveDirectories = () => {
		const values = paths.split(/\r?\n/).map((path) => path.trim()).filter(Boolean);
		void apply("directories", () => mcp.saveDirectories(values), (directories) => {
			setSettings((current) => current && {...current, logDirectories: directories});
			setDirectoryDraft(null);
			message.success("日志目录已保存");
		});
	};

	const permissionDetails = settings?.keys.find(({id}) => id === permissionDetailsId);
	const columns: TableColumnsType<McpKeyInfo> = [
		{title: "名称", dataIndex: "name", width: 180},
		{title: "密钥", dataIndex: "hint", width: 156, render: (hint: string) => <Text code>{hint}</Text>},
		{title: "权限", dataIndex: "permissions", render: (permissions: McpPermission[], key) => (
			<Space size={8}>
				<Text>{permissions.length} 项</Text>
				<Button type="link" size="small" aria-haspopup="dialog" aria-label={`查看详情 · ${key.name}`}
					onClick={() => setPermissionDetailsId(key.id)}>查看详情</Button>
			</Space>
		)},
		{title: "状态", dataIndex: "enabled", width: 86, render: (enabled: boolean, key) => (
			<Switch checked={enabled} checkedChildren="启用" unCheckedChildren="禁用" aria-label={`${key.name} 启用状态`}
				disabled={Boolean(busy)} loading={busy === key.id}
				onChange={(value) => changeKeyState(key, value)} />
		)},
		{title: "创建时间", dataIndex: "createdAt", width: 184, render: (time: number) =>
			new Date(time * 1000).toLocaleString("zh-CN", {hour12: false})},
		{title: "操作", key: "actions", width: 128, render: (_, key) => (
			<Space size={4}>
				<Button type="text" size="small" icon={<SettingOutlined />} aria-label={`设置权限 ${key.name}`}
					disabled={Boolean(busy)} onClick={() => openKeyEditor(key)}>设置</Button>
				<Popconfirm title={`删除「${key.name}」密钥？`} okText="删除" cancelText="取消"
					okButtonProps={{danger: true}} onConfirm={() => deleteKey(key.id)}>
					<Button type="text" danger size="small" icon={<DeleteOutlined />} disabled={Boolean(busy)}>删除</Button>
				</Popconfirm>
			</Space>
		)}
	];

	return (
		<div className="mcp-settings-page">
			{settings && <Flex justify="end" className="mcp-settings-heading">
				<Button icon={<LockOutlined />} loading={busy === "lock"} disabled={Boolean(busy)} onClick={lock}>锁定 Vault</Button>
			</Flex>}

			{!settings ? (
				<Card className="mcp-settings-unlock" title="解锁 MCP 设置">
					{access === "loading" ? <Spin /> : access === "setup" ? (
						<Alert type="info" showIcon title="请先通过左侧底部的「设置密钥」设置 Vault 密钥。" />
					) : access === "error" ? (
						<Flex vertical align="start" gap={12}>
							<Alert type="error" showIcon title="无法读取 MCP 设置" />
							<Button onClick={() => void refresh()}>重试</Button>
						</Flex>
					) : (
						<Button type="primary" icon={<LockOutlined />} onClick={() => setUnlockOpen(true)}>解锁 Vault</Button>
					)}
				</Card>
			) : (
				<Flex vertical gap={16}>
					<Card title="MCP 地址" extra={isDesktopApp() && (
						<Space wrap>
							<Text>MCP 服务</Text>
							<Switch aria-label="MCP 服务" checked={lan?.serviceEnabled ?? false}
								disabled={!lan || Boolean(busy)} loading={busy === "service"}
								onChange={(enabled) => void apply("service", () => mcp.setService(enabled), setLan)} />
							<Text>允许局域网访问</Text>
							<Switch aria-label="允许局域网访问" checked={lan?.enabled ?? false}
								disabled={!lan?.serviceEnabled || Boolean(busy)} loading={busy === "lan"}
								onChange={(enabled) => void apply("lan", () => mcp.setLan(enabled), (next) => {
									setLan(next);
									if (!next.enabled) setAddress("");
								})} />
						</Space>
					)}>
						{lanError && <Alert type="error" title="无法读取 MCP 服务设置"
							action={<Button size="small" onClick={() => void refresh()}>重试</Button>} />}
						{lan?.serviceEnabled === false ? (
							<Alert type="info" showIcon title="MCP 服务已关闭，本机和局域网均无法访问。重新开启后将沿用当前局域网设置。" />
						) : addresses.length ? (
							<>
								<Space.Compact className="mcp-settings-address">
									<Select aria-label="MCP 地址" value={selectedAddress} onChange={setAddress}
										options={addresses.map((url) => ({label: (lan?.addresses.includes(url) ? "局域网 · " : "本机 · ") + url, value: url}))} />
									<Button icon={<CopyOutlined />} onClick={() => void copy(selectedAddress, "MCP 地址")}>复制地址</Button>
								</Space.Compact>
								{lan?.enabled && <div><Text type="warning">{lan.addresses.length
									? "局域网使用明文 HTTP，请仅在可信网络中开启。"
									: "暂无可用的局域网地址，正在检测网络和端口。"}</Text></div>}
								<Text type="secondary">Streamable HTTP · 请求头 Authorization: Bearer &lt;MCP 密钥&gt;</Text>
							</>
						) : <Alert type="warning" showIcon title="未检测到局域网 IPv4 地址" />}
					</Card>
					<Card title="MCP 密钥" extra={
						<Button type="primary" icon={<PlusOutlined />} disabled={Boolean(busy)}
							onClick={() => openKeyEditor()}>添加密钥</Button>
					}>
						<Table className="mcp-settings-key-table" size="small" bordered rowKey="id" columns={columns} dataSource={settings.keys}
							scroll={{x: 980}} pagination={{pageSize: 10, hideOnSinglePage: true}}
							locale={{emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无 MCP 密钥" />}} />
					</Card>
					<Card title="授权日志目录">
						<Flex vertical gap={8}>
							<Text type="secondary">每行填写一个服务端的绝对路径。日志工具可读取这些目录中的 .log 和 .txt 文件。</Text>
							<Input.TextArea aria-label="授权日志目录" value={paths} autoSize={{minRows: 3, maxRows: 8}}
								onChange={(event) => setDirectoryDraft(event.target.value)} />
							<Flex justify="end">
								<Button icon={<CheckOutlined />} onClick={saveDirectories}
									disabled={Boolean(busy)} loading={busy === "directories"}>保存目录</Button>
							</Flex>
						</Flex>
					</Card>
				</Flex>
			)}

			<VaultUnlockModal open={active && unlockOpen} onCancel={() => setUnlockOpen(false)}
				onUnlocked={() => setUnlockOpen(false)} />

			<Modal title={permissionDetails && `权限详情 · ${permissionDetails.name}`}
				open={active && Boolean(permissionDetails)} destroyOnHidden footer={null}
				onCancel={() => setPermissionDetailsId(null)}>
				{permissionDetails && <GrantedPermissionTree name={permissionDetails.name} permissions={permissionDetails.permissions} />}
			</Modal>

			<Modal title={!keyEditor || keyEditor === "create" ? "添加 MCP 密钥" : `设置权限 · ${keyEditor.name}`}
				open={active && Boolean(keyEditor)} destroyOnHidden
				onCancel={() => setKeyEditor(null)} onOk={() => keyForm.submit()}
				okText={keyEditor === "create" ? "创建" : "保存"} cancelText="取消"
				confirmLoading={busy === "create" || busy.startsWith("permissions:")}>
				<Form form={keyForm} layout="vertical" onFinish={submitKey}>
					{keyEditor === "create" && (
						<Form.Item name="name" label="名称" rules={[{required: true, whitespace: true, max: 80}]}>
							<Input autoComplete="off" maxLength={80} />
						</Form.Item>
					)}
					<Form.Item name="permissions" label="权限" valuePropName="checkedKeys" trigger="onCheck"
						getValueFromEvent={checkedPermissions} validateTrigger="onCheck"
						rules={[{type: "array", min: 1, required: true, message: "至少选择一项权限"}]}>
						<Tree className="mcp-settings-permissions" aria-label="MCP 权限" checkable selectable={false}
							showLine defaultExpandedKeys={[allPermissionsKey]} treeData={permissionTree} />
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
