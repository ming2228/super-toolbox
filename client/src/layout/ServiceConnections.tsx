import {useEffect, useState} from "react";
import {Alert, App, Button, Flex, Form, Input, Modal, Tag, Typography} from "antd";
import {ApiOutlined, PlusOutlined} from "@ant-design/icons";
import {
	createConnection, deleteConnection, getConnections, testConnection, updateConnection,
	type ServiceAddress, type ServiceConnection,
} from "../http/serviceConnections.ts";
import {activeServiceId, forgetService, serviceUsername, switchService} from "../http/serviceContext.ts";
import "./ServiceConnections.css";

const local: ServiceConnection = {id: "local", name: "本地服务", url: ""};
const insecure = (url: string) => /^http:/i.test(url.trim());
const warning = "HTTP 会明文传输密码、登录凭证和工具数据。建议使用 HTTPS。";
const errorText = (error: unknown) => error instanceof Error ? error.message : "操作失败，请重试";

type Props = {
	username?: string;
	login?: boolean;
	onConnections?: (items: ServiceConnection[]) => void;
	onForget?: (id: string) => void;
};

export function ServiceConnections(props: Props) {
	return window.superToolboxDesktop === true ? <DesktopConnections {...props} /> : null;
}

function DesktopConnections({username, login, onConnections, onForget}: Props) {
	const {message, modal} = App.useApp();
	const active = activeServiceId();
	const [connections, setConnections] = useState<ServiceConnection[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [open, setOpen] = useState(false);
	const [editing, setEditing] = useState<ServiceConnection>();
	const [busy, setBusy] = useState("");
	const current = connections.find(item => item.id === active);
	const name = active === local.id ? local.name : current?.name ?? "远程服务";

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		getConnections().then(list => {
			if (!cancelled) {
				setError("");
				setConnections(list);
			}
		}).catch(reason => {
			if (!cancelled) setError(errorText(reason));
		}).finally(() => {
			if (!cancelled) setLoading(false);
		});
		return () => { cancelled = true; };
	}, [open]);

	useEffect(() => {
		if (!loading && !error) onConnections?.(connections);
	}, [connections, loading, error, onConnections]);

	async function run(key: string, action: () => Promise<void>) {
		if (busy) return;
		setBusy(key);
		try {
			await action();
		} catch (reason) {
			message.error(errorText(reason));
		} finally {
			setBusy("");
		}
	}

	function select(item: ServiceConnection) {
		modal.confirm({
			title: `切换到「${item.name}」？`,
			content: <Flex vertical gap={8}>
				{item.url && <Typography.Text>{item.url}</Typography.Text>}
				{insecure(item.url) && <Alert type="warning" showIcon title={warning} />}
				切换会重新加载所有工具，请先保存当前工作。其他服务会保留登录状态。
			</Flex>,
			okText: "确认切换", cancelText: "取消",
			onOk() {
				try { switchService(item.id); } catch (reason) { message.error(errorText(reason)); }
			},
		});
	}

	function remove(item: ServiceConnection) {
		modal.confirm({
			title: `删除「${item.name}」？`,
			content: "将清除此连接在本机的登录凭证、偏好和本地草稿，服务端数据会保留。",
			okText: "确认删除", okButtonProps: {danger: true}, cancelText: "取消",
			onOk: () => run("delete", async () => {
				await deleteConnection(item.id);
				setConnections(items => items.filter(entry => entry.id !== item.id));
				onForget?.(item.id);
				forgetService(item.id);
			}),
		});
	}

	function save(values: ServiceAddress) {
		if (!editing) return;
		const {id} = editing;
		return run("save", async () => {
			const data = {name: values.name.trim(), url: values.url.trim()};
			const saved = id ? await updateConnection(id, data) : await createConnection(data);
			setConnections(items => id ? items.map(entry => entry.id === id ? saved : entry) : [...items, saved]);
			setEditing(undefined);
			if (id && saved.id !== id) {
				onForget?.(id);
				forgetService(id);
			}
			message.success("服务连接已保存");
		});
	}

	function test(url: string) {
		return run("test", async () => {
			const result = await testConnection(url.trim());
			message.success(`连接成功 · ${result.url}`);
		});
	}

	const trigger = onConnections ? (
		<Button type="link" size="small" onClick={() => setOpen(true)}>管理连接</Button>
	) : (
		<Button icon={<ApiOutlined />} aria-label="服务连接" title={`服务连接 · ${name}`} onClick={() => setOpen(true)}>
			<Typography.Text ellipsis>服务连接 · {name}</Typography.Text>
		</Button>
	);
	return <>
		{login ? <Flex vertical align="center" gap={6} className="service-login-header">
			{trigger}
			{current && <Typography.Text>{current.url}</Typography.Text>}
			{current && insecure(current.url) && <Typography.Text type="warning">{warning}</Typography.Text>}
		</Flex> : trigger}
		<Modal open={open} title="服务连接" width={640} footer={null} onCancel={() => setOpen(false)}>
			<Flex vertical gap={12}>
				{error && <Alert type="error" title={error} showIcon action={
					<Button loading={busy === "retry"} onClick={() => run("retry", async () => {
						setConnections(await getConnections());
						setError("");
					})}>重试</Button>
				} />}
				<Flex align="center" justify="space-between" gap={12} wrap>
					<Typography.Text type="secondary">每个服务单独登录，切换时保留其他服务的登录状态。</Typography.Text>
					<Button icon={<PlusOutlined />} type="primary" disabled={loading || !!busy || !!error}
						onClick={() => setEditing({id: "", name: "", url: ""})}>添加服务</Button>
				</Flex>
				{loading && <Typography.Text type="secondary">正在读取服务列表…</Typography.Text>}
				<div className="service-list">
					{[local, ...connections].map(item => {
						const selected = item.id === active;
						const user = (selected && username) || serviceUsername(item.id);
						return <Flex className="service-row" data-service-id={item.id} key={item.id} align="center" gap={12} wrap>
							<Flex vertical gap={4} className="service-info">
								<div><strong>{item.name}</strong> {selected && <Tag color="blue">当前服务</Tag>}</div>
								{item.url && <Typography.Text type={insecure(item.url) ? "warning" : "secondary"}>
									{item.url}{insecure(item.url) && " · 明文传输"}
								</Typography.Text>}
								<Typography.Text type="secondary">{user ? `${selected && username ? "当前账号" : "上次登录"} · ${user}` : "未登录"}</Typography.Text>
							</Flex>
							<Flex gap={8}>
								{item.id !== local.id && <>
									<Button disabled={!!busy} onClick={() => setEditing(item)}>编辑</Button>
									<Button danger disabled={selected || !!busy} title={selected ? "请先切换到其他服务" : undefined}
										onClick={() => remove(item)}>删除</Button>
								</>}
								{!onConnections && !selected && <Button type="primary" disabled={!!busy && item.id !== local.id}
									onClick={() => select(item)}>切换</Button>}
							</Flex>
						</Flex>;
					})}
				</div>
			</Flex>
		</Modal>
		{editing && <ConnectionEditor item={editing} current={active === editing.id} busy={busy}
			close={() => setEditing(undefined)} save={save} test={test} />}
	</>;
}

function ConnectionEditor({item, current, busy, close, save, test}: {
	item: ServiceConnection; current: boolean; busy: string; close: () => void;
	save: (data: ServiceAddress) => void; test: (url: string) => void;
}) {
	const [form] = Form.useForm<ServiceAddress>();
	const url = Form.useWatch("url", form) ?? item.url;
	return <Modal open title={item.id ? "编辑服务" : "添加服务"} footer={null} onCancel={busy ? undefined : close}>
		<Form form={form} layout="vertical" initialValues={item} onFinish={save} disabled={!!busy} autoComplete="off">
			<Form.Item label="服务名称" name="name" rules={[{required: true, whitespace: true, message: "请输入服务名称"}]}>
				<Input autoFocus placeholder="例如：办公室" />
			</Form.Item>
			<Form.Item label="服务地址" name="url" rules={[{required: true, whitespace: true, message: "请输入服务地址"}]}
				extra={current ? "如需修改地址，请先切换到其他服务。" : "请输入带 http:// 或 https:// 的 Super Toolbox 服务地址。"}>
				<Input disabled={current || !!busy} placeholder="https://tools.example.com" spellCheck={false} />
			</Form.Item>
			<Flex vertical gap={12}>
				{insecure(url) && <Alert showIcon type="warning" title={warning} />}
				{item.id && url.trim() !== item.url && <Alert showIcon type="info" title="更换地址将清除原连接的本地偏好和草稿，需要重新登录。" />}
				<Flex justify="space-between">
					<Button loading={busy === "test"} disabled={!!busy || !url.trim()} onClick={() => test(url)}>测试连接</Button>
					<Flex gap={8}>
						<Button onClick={close}>取消</Button>
						<Button type="primary" htmlType="submit" loading={busy === "save"}>保存</Button>
					</Flex>
				</Flex>
			</Flex>
		</Form>
	</Modal>;
}
