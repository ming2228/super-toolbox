import {useEffect, useState} from "react";
import {CopyOutlined} from "@ant-design/icons";
import {Alert, Button, Flex, Segmented, Select, Space, Spin, Switch, Typography, message} from "antd";
import {browserAddress} from "../http/apiBase.ts";
import mcp, {type McpLan} from "../http/mcpSettings.ts";
import {copyToClipboard} from "../utils/utils.ts";

const {Text} = Typography;

export function CopyButton({value, label, disabled}: {value: string; label: string; disabled?: boolean}) {
	return <Button disabled={disabled} icon={<CopyOutlined />} onClick={async () => {
		try {
			await copyToClipboard(value);
			message.success(`已复制${label}`);
		} catch {
			message.error("复制失败");
		}
	}}>复制{label}</Button>;
}

export default function McpConnection({addresses, manage = false}: {addresses: string[]; manage?: boolean}) {
	const [lan, setLan] = useState<McpLan | null>(null);
	const [busy, setBusy] = useState("");
	const [error, setError] = useState(false);
	const [format, setFormat] = useState("JSON");
	const [address, setAddress] = useState("");

	useEffect(() => {
		if (busy || error) return;
		let cancelled = false;
		let timer: number | undefined;
		let sequence = 0;
		const load = async () => {
			window.clearTimeout(timer);
			const current = ++sequence;
			const result = await mcp.getLan();
			if (cancelled || current !== sequence) return;
			if (!result.success) return setError(true);
			const data = result.result;
			setLan(data);
			timer = window.setTimeout(load, data.enabled && data.serviceEnabled && !data.addresses.length ? 3000 : 15000);
		};
		void load();
		window.addEventListener("super-toolbox-mcp-changed", load);
		return () => {
			window.removeEventListener("super-toolbox-mcp-changed", load);
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [busy, error]);

	const change = async (key: "service" | "lan", enabled: boolean) => {
		setBusy(key);
		const result = await (key === "service" ? mcp.setService(enabled) : mcp.setLan(enabled));
		setBusy("");
		if (!result.success) return message.error(result.message || "操作失败");
		setLan(result.result);
	};

	if (error) return <Alert type="error" title="无法读取 MCP 服务设置"
		action={<Button size="small" onClick={() => setError(false)}>重试</Button>} />;
	if (!lan) return <Spin />;
	const remote = lan.enabled ? lan.addresses.map(url => browserAddress(url)) : [];
	const urls = [...new Set([...addresses.map(url => browserAddress(url)), ...remote])];
	const selected = urls.includes(address) ? address : urls[0];
	const example = format === "Codex" ? [
		"[mcp_servers.super-toolbox]",
		"url = " + JSON.stringify(selected ?? "<MCP 地址>"),
		'bearer_token_env_var = "SUPER_TOOLBOX_MCP_KEY"',
	].join("\n") : JSON.stringify({mcpServers: {"super-toolbox": {
		type: "http", url: selected ?? "<MCP 地址>", headers: {Authorization: "Bearer <MCP 密钥>"}
	}}}, null, 2);

	return <Flex vertical gap={12}>
		{manage && <Space wrap>
			<Text>启用 MCP</Text>
			<Switch aria-label="启用 MCP" checked={lan.serviceEnabled} disabled={!!busy} loading={busy === "service"}
				onChange={enabled => void change("service", enabled)} />
			<Text>允许局域网访问</Text>
			<Switch aria-label="允许局域网访问" checked={lan.enabled} disabled={!lan.serviceEnabled || !!busy}
				loading={busy === "lan"} onChange={enabled => void change("lan", enabled)} />
		</Space>}
		{!lan.serviceEnabled && !manage ? <Alert type="info" showIcon title="MCP 服务已关闭，开启后才能连接。" />
			: <Flex vertical gap={4}>
				{manage && <Text strong>服务地址</Text>}
				{selected ? <Space.Compact className="mcp-settings-address">
					<Select disabled={!lan.serviceEnabled} aria-label="MCP 地址" value={selected} onChange={setAddress}
						options={urls.map(url => ({label: (remote.includes(url) ? "局域网 · " : "本机 · ") + url, value: url}))} />
					<CopyButton value={selected} label="地址" disabled={!lan.serviceEnabled || !!busy} />
				</Space.Compact> : <Text type="warning">暂无可用的 MCP 地址</Text>}
				{lan.serviceEnabled && lan.enabled && <Text type="warning">{lan.addresses.length
					? "局域网使用明文 HTTP，请仅在可信网络中开启。"
					: "暂无可用的局域网地址，正在检测网络和端口。"}</Text>}
			</Flex>}
		{!manage && <>
			<Text>传输方式为 Streamable HTTP。请使用创建时保存的完整密钥。</Text>
			<Text code>Authorization: Bearer &lt;MCP 密钥&gt;</Text>
			<Flex justify="space-between" align="center">
				<Segmented aria-label="客户端配置示例" options={["JSON", "Codex"]} value={format} onChange={value => setFormat(String(value))} />
				<CopyButton value={example} label="示例" />
			</Flex>
			{format === "Codex" && <Text>将以下配置加入 config.toml，并在启动 Codex 的环境中设置 SUPER_TOOLBOX_MCP_KEY，值为密钥本身。原有 node-tools 连接和 NODE_TOOLS_MCP_KEY 可继续使用，无需重复添加。</Text>}
			<Typography.Paragraph><pre>{example}</pre></Typography.Paragraph>
		</>}
	</Flex>;
}
