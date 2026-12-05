import {useCallback, useEffect, useRef, useState} from "react";
import {CheckOutlined, CopyOutlined, DeleteOutlined, LockOutlined, PlusOutlined, SettingOutlined} from "@ant-design/icons";
import {
	Alert, Button, Card, Checkbox, Empty, Flex, Form, Input, Modal, Popconfirm, Select, Space,
	Spin, Switch, Table, Tag, Tooltip, Typography, message
} from "antd";
import type {TableColumnsType} from "antd";
import VaultUnlockModal from "../components/VaultUnlockModal.tsx";
import mcp, {type McpSettings} from "../http/mcpSettings.ts";
import vault from "../http/vault.ts";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import {copyToClipboard} from "../utils/utils.ts";
import {notifyVaultStatusChanged, subscribeVaultStatusChanged} from "../utils/vaultStatusSync.ts";
import {MCP_PERMISSIONS, type McpKeyInfo, type McpPermission} from "../../../shared/mcpPermissions.ts";
import "./McpSettingsPage.css";

const {Text, Title} = Typography;
const permissionOptions = MCP_PERMISSIONS.map(({value, label}) => ({value, label}));
const permissionLabels = new Map<McpPermission, string>(MCP_PERMISSIONS.map(({value, label}) => [value, label]));
const defaultPermissions: McpPermission[] = ["strings", "redis.read", "logs.read", "http.read"];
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
	const [directoryDraft, setDirectoryDraft] = useState<string | null>(null);
	const [keyEditor, setKeyEditor] = useState<"create" | McpKeyInfo | null>(null);
	const [tokenDialog, setTokenDialog] = useState<{token: string; created: boolean} | null>(null);
	const [keyForm] = Form.useForm<KeyValues>();

	const clearSettings = useCallback(() => {
		accessVersion.current += 1;
		setSettings(null);
		setAddress("");
		setDirectoryDraft(null);
		setKeyEditor(null);
		setTokenDialog(null);
	}, []);

	const refresh = useCallback(async () => {
		const version = ++readVersion.current;
		const result = await mcp.get();
		if (version !== readVersion.current) return;
		if (result.success && result.result) {
			const data = result.result;
			setSettings(data);
			setAddress((current) => data.addresses.includes(current) ? current : data.addresses[0] ?? "");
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
		return () => {
			readVersion.current += 1;
			accessVersion.current += 1;
			unsubscribe();
			window.removeEventListener("focus", reload);
		};
	}, [active, refresh]);

	useEffect(() => {
		if (!active) setTokenDialog(null);
	}, [active]);

	useEffect(() => {
		if (!active || !settings) return;
		const delay = Math.min(2_147_483_647, settings.vaultRemainingMs + 50);
		const timer = window.setTimeout(() => void refresh(), delay);
		return () => window.clearTimeout(timer);
	}, [active, settings, refresh]);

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
				setTokenDialog({token, created: true});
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

	const copyKey = (id: string) => {
		const version = accessVersion.current;
		void apply(`copy:${id}`, () => mcp.copyKey(id), async ({token}) => {
			try {
				await copyToClipboard(token);
				if (version === accessVersion.current) message.success("已复制密钥");
			} catch {
				if (version === accessVersion.current) setTokenDialog({token, created: false});
			}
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

	const columns: TableColumnsType<McpKeyInfo> = [
		{title: "名称", dataIndex: "name", width: 180},
		{title: "密钥", dataIndex: "hint", width: 156, render: (hint: string) => <Text code>{hint}</Text>},
		{title: "权限", dataIndex: "permissions", render: (permissions: McpPermission[]) => (
			<Flex gap={4} wrap>{permissions.map((permission) =>
				<Tag key={permission}>{permissionLabels.get(permission)}</Tag>
			)}</Flex>
		)},
		{title: "状态", dataIndex: "enabled", width: 86, render: (enabled: boolean, key) => (
			<Switch checked={enabled} checkedChildren="启用" unCheckedChildren="禁用" aria-label={`${key.name} 启用状态`}
				disabled={Boolean(busy)} loading={busy === key.id}
				onChange={(value) => changeKeyState(key, value)} />
		)},
		{title: "创建时间", dataIndex: "createdAt", width: 184, render: (time: number) =>
			new Date(time * 1000).toLocaleString("zh-CN", {hour12: false})},
		{title: "操作", key: "actions", width: 226, render: (_, key) => (
			<Space size={4}>
				<Tooltip title={key.canCopy ? undefined : "此旧密钥只保存了哈希，无法复制完整密钥"}>
					<span>
						<Button type="text" size="small" icon={<CopyOutlined />} aria-label={`复制密钥 ${key.name}`}
							disabled={!key.canCopy || Boolean(busy)} loading={busy === `copy:${key.id}`}
							onClick={() => copyKey(key.id)}>复制密钥</Button>
					</span>
				</Tooltip>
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
			<Flex justify="space-between" align="center" className="mcp-settings-heading">
				<Title level={4}>MCP 设置</Title>
				{settings && <Button icon={<LockOutlined />} loading={busy === "lock"} disabled={Boolean(busy)}
					onClick={lock}>锁定 Vault</Button>}
			</Flex>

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
					<Card title="局域网地址">
						{settings.addresses.length ? (
							<>
								<Space.Compact className="mcp-settings-address">
									<Select aria-label="MCP 局域网地址" value={address} onChange={setAddress}
										options={settings.addresses.map((url) => ({label: url, value: url}))} />
									<Button icon={<CopyOutlined />} onClick={() => void copy(address, "MCP 地址")}>复制地址</Button>
								</Space.Compact>
								<Text type="secondary">Streamable HTTP · 请求头 Authorization: Bearer &lt;MCP 密钥&gt;</Text>
							</>
						) : <Alert type="warning" showIcon title="未检测到局域网 IPv4 地址" />}
					</Card>
					<Card title="MCP 密钥" extra={
						<Button type="primary" icon={<PlusOutlined />} disabled={Boolean(busy)}
							onClick={() => openKeyEditor()}>添加密钥</Button>
					}>
						<Table size="small" rowKey="id" columns={columns} dataSource={settings.keys}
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
					<Form.Item name="permissions" label="权限" rules={[{type: "array", min: 1, required: true, message: "至少选择一项权限"}]}>
						<Checkbox.Group className="mcp-settings-permissions" options={permissionOptions} />
					</Form.Item>
				</Form>
			</Modal>

			{active && tokenDialog && (
				<Modal title={tokenDialog.created ? "MCP 密钥已创建" : "复制 MCP 密钥"}
					open onCancel={() => setTokenDialog(null)}
					footer={<Button type="primary" onClick={() => setTokenDialog(null)}>完成</Button>}>
					<Flex vertical gap={12}>
						{!tokenDialog.created && <Text>自动复制失败，可再次点击复制或选中文本手动复制。</Text>}
						<Space.Compact block>
							<Input aria-label="完整 MCP 密钥" readOnly value={tokenDialog.token} />
							<Button icon={<CopyOutlined />} onClick={() => void copy(tokenDialog.token, "密钥")}>复制密钥</Button>
						</Space.Compact>
					</Flex>
				</Modal>
			)}
		</div>
	);
}
