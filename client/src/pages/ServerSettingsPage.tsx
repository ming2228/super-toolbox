import CaptureSettings from "../components/capture/CaptureSettings";
import {useLocation} from "react-router-dom";
import {GitCredentialsSettings} from "../components/git/GitRemote";
import TrustedDirectories from "../components/projectRunner/TrustedDirectories";
import EnvironmentSettings from "../components/projectRunner/EnvironmentSettings";
import {useEffect, useState} from "react";
import {CheckOutlined} from "@ant-design/icons";
import {Alert, App, Button, Card, Divider, Flex, Input, Space, Spin, Switch, Typography} from "antd";
import {webAccessLink} from "../http/webServer.ts";
import {browserAddress} from "../http/apiBase.ts";
import {usesLocalService} from "../http/serviceContext.ts";
import mcp from "../http/mcpSettings.ts";
import {getServerSettings, setServerSettings, type ServerSettings} from "../http/serverSettings.ts";
import McpConnection, {CopyButton} from "./McpConnection.tsx";
import "./McpSettingsPage.css";

const {Text} = Typography;

function WebSettings() {
	const {modal, message} = App.useApp();
	const [web, setWeb] = useState<ServerSettings | null>(null);
	const [busy, setBusy] = useState("");
	const [error, setError] = useState(false);

	useEffect(() => {
		if (busy || error) return;
		let cancelled = false;
		const load = async () => {
			const result = await getServerSettings();
			if (cancelled) return;
			if (result.success) setWeb(result.result);
			else setError(true);
		};
		void load();
		window.addEventListener("focus", load);
		return () => {
			cancelled = true;
			window.removeEventListener("focus", load);
		};
	}, [busy, error]);

	const change = (field: "webEnabled" | "lanEnabled", enabled: boolean) => {
		const apply = async () => {
			setBusy(field);
			const result = await setServerSettings(field === "webEnabled" ? {webEnabled: enabled} : {lanEnabled: enabled});
			setBusy("");
			if (result.success) setWeb(result.result);
			else message.error(result.message || "操作失败");
		};
		if (!enabled && !usesLocalService()) {
			modal.confirm({
				title: field === "webEnabled" ? "关闭 Web 端？" : "关闭 Web 局域网访问？",
				content: "当前浏览器可能会断开连接。请先保存工作，可在桌面 App 中重新开启。",
				okText: "确认关闭", cancelText: "取消", onOk: apply
			});
		} else void apply();
	};

	if (error) return <Alert type="error" title="无法读取 Web 设置"
		action={<Button onClick={() => setError(false)}>重试</Button>} />;
	if (!web) return <Spin />;
	return <Flex vertical gap={12}>
		{web.desktop ? <Space wrap>
			<Text>启用 Web 端</Text>
			<Switch aria-label="启用 Web 端" checked={web.webEnabled} disabled={!!busy} loading={busy === "webEnabled"}
				onChange={enabled => change("webEnabled", enabled)} />
			<Text>允许局域网访问</Text>
			<Switch aria-label="允许 Web 局域网访问" checked={web.lanEnabled} disabled={!web.webEnabled || !!busy}
				loading={busy === "lanEnabled"} onChange={enabled => change("lanEnabled", enabled)} />
		</Space> : <Text type="secondary">独立服务的 Web 端{web.webEnabled ? "已开启" : "已关闭"}，由部署配置管理。</Text>}
		{web.desktop && <Text type="secondary">浏览器访问需要账号和密码。局域网使用明文 HTTP，请仅在可信网络中开启。</Text>}
		{web.addresses.map(url => {
			const {label, address, href} = webAccessLink(browserAddress(url), web.desktop);
			return <Flex vertical gap={4} key={address}>
				<Text strong>{label}</Text>
				<Space.Compact className="mcp-settings-address">
					<Input aria-label={label + " Web 地址"} readOnly value={address} title={href} />
					<CopyButton value={href} label="地址" />
				</Space.Compact>
			</Flex>;
		})}
	</Flex>;
}

function McpSettings() {
	const {message} = App.useApp();
	const [addresses, setAddresses] = useState<string[] | null>(null);
	const [paths, setPaths] = useState("");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState(false);

	useEffect(() => {
		if (error) return;
		let cancelled = false;
		void mcp.get().then(result => {
			if (cancelled) return;
			if (!result.success || !result.result?.isRoot) return setError(true);
			setAddresses(result.result.addresses);
			setPaths(result.result.logDirectories.map(({path}) => path).join("\n"));
		});
		return () => { cancelled = true; };
	}, [error]);

	const save = async () => {
		setSaving(true);
		const result = await mcp.saveDirectories(paths.split(/\r?\n/).map(path => path.trim()).filter(Boolean));
		setSaving(false);
		if (!result.success) return message.error(result.message || "保存失败");
		setPaths(result.result.map(({path}) => path).join("\n"));
		message.success("授权访问目录已保存");
	};

	if (error) return <Alert type="error" title="无法读取 MCP 设置" action={<Button onClick={() => setError(false)}>重试</Button>} />;
	if (!addresses) return <Spin />;
	return <Card title="MCP 服务">
		<McpConnection addresses={addresses} manage />
		<Divider style={{marginBlock: 16}} />
		<Flex vertical gap={8}>
			<Text strong>授权访问目录</Text>
			<Text type="secondary">每行填写一个服务端绝对路径。此授权仅供 MCP 读取目录中的 .log 和 .txt 文件。</Text>
			<Input.TextArea aria-label="授权访问目录" value={paths} autoSize={{minRows: 3, maxRows: 8}}
				disabled={saving} onChange={event => setPaths(event.target.value)} />
			<Flex justify="end">
				<Button icon={<CheckOutlined />} onClick={save} loading={saving}>保存目录</Button>
			</Flex>
		</Flex>
	</Card>;
}

export default function ServerSettingsPage({canManageRunner}: {canManageRunner: boolean}) {
	const {hash} = useLocation();
	useEffect(() => {
		if (hash === "#git-credentials") document.getElementById("git-credentials")?.scrollIntoView({block: "start"});
		if (canManageRunner && hash === "#trusted-projects") document.getElementById("trusted-projects")?.scrollIntoView({block: "start"});
	}, [hash, canManageRunner]);
	return <Flex className="mcp-settings-page" vertical gap={16}>
		{window.toolboxCapture && <CaptureSettings/>}
		<Card title="Web 端"><WebSettings /></Card>
		{canManageRunner && <div id="trusted-projects"><TrustedDirectories /></div>}
		{canManageRunner && <EnvironmentSettings />}
		<div id="git-credentials"><Card title="Git 凭据管理"><GitCredentialsSettings /></Card></div>
		<McpSettings />
	</Flex>;
}
