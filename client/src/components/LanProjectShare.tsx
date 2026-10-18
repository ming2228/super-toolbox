import {useEffect, useState} from "react";
import {Alert, Button, Flex, Input, Modal, QRCode, Select, Spin, Typography, message} from "antd";
import {CopyOutlined, QrcodeOutlined, ReloadOutlined} from "@ant-design/icons";
import localFiles from "../http/localFiles.ts";
import {buildLanShareUrl, selectLanShareHost} from "../utils/lanShareUrl.ts";
import {copyToClipboard} from "../utils/utils.ts";

const {Text} = Typography;

type Props = {
	name: string;
	sharePath: string;
	enabled: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
};

export default function LanProjectShare({name, sharePath, enabled, open, onOpenChange}: Props) {
	const [addresses, setAddresses] = useState<string[]>([]);
	const [host, setHost] = useState("");
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [revision, setRevision] = useState(0);

	useEffect(() => {
		if (!open || !enabled) return;
		let cancelled = false;
		setLoading(true);
		setError("");
		void (async () => {
			try {
				const res = await localFiles.getLanAddresses();
				if (cancelled) return;
				if (res.code !== 200 || !res.result) throw new Error("获取局域网地址失败");
				const next = res.result.addresses;
				setAddresses(next);
				setHost((prev) => selectLanShareHost(next, window.location.hostname, prev));
				if (!next.length) setError("未检测到局域网地址，请连接 Wi-Fi 或有线网络后重试。");
			} catch {
				if (!cancelled) setError("获取局域网地址失败，请检查网络后重试。");
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [open, enabled, revision]);

	useEffect(() => {
		if (error && host) message.error(error);
	}, [error, host]);

	const url = host ? buildLanShareUrl(window.location, host, sharePath) : "";
	const copyLink = async (local = false) => {
		try {
			await copyToClipboard(local ? buildLanShareUrl(window.location, "localhost", sharePath) : url);
			message.success(local ? "本机链接已复制，仅限这台电脑访问" : "局域网链接已复制");
		} catch {
			message.error("复制失败，请手动选择并复制链接");
		}
	};
	const refresh = () => {
		setLoading(true);
		setRevision((prev) => prev + 1);
	};

	return (
		<>
			<Button
				size="small"
				icon={<QrcodeOutlined />}
				onClick={() => {
					setLoading(true);
					onOpenChange(true);
				}}
			>
				分享
			</Button>
			<Modal
				open={open}
				onCancel={() => onOpenChange(false)}
				footer={null}
				centered
				width={384}
				styles={{body: {maxHeight: "calc(100dvh - 160px)", overflowY: "auto"}}}
				title={<Text ellipsis style={{maxWidth: 280}}>分享 · {name}</Text>}
			>
				<Flex vertical gap={12}>
					{!enabled ? (
						<Alert type="warning" showIcon title="项目尚未启用" description="请先打开表格中的启用开关，再分享给其他设备。" />
					) : (
						<>
							{loading && !host ? (
								<Flex vertical align="center" justify="center" gap={12} style={{minHeight: 208}}>
									<Spin />
									<Text type="secondary">正在获取局域网地址…</Text>
								</Flex>
							) : error && !host ? (
								<Alert type="warning" showIcon title={error} action={<Button size="small" onClick={refresh}>重试</Button>} />
							) : (
								<>
									<Flex vertical align="center" gap={8}>
										<div role="img" aria-label={`${name}的局域网分享二维码`} style={{background: "#fff", padding: 8, borderRadius: 8}}>
											<QRCode value={url} size={192} type="svg" bgColor="#fff" color="#000" bordered={false} />
										</div>
										<Text>手机扫码访问共享文件夹</Text>
										<Text type="secondary" style={{fontSize: 12}}>手机与电脑需连接同一局域网（如同一 Wi-Fi）</Text>
									</Flex>
									{addresses.length > 1 && (
										<Flex vertical gap={4}>
											<Text type="secondary">局域网地址（无法访问时可切换）</Text>
											<Select aria-label="局域网地址" value={host} onChange={setHost} options={addresses.map((address) => ({value: address, label: address}))} />
										</Flex>
									)}
									<Input aria-label="局域网分享链接" value={url} readOnly onFocus={(e) => e.target.select()} />
									<Button type="primary" icon={<CopyOutlined />} onClick={() => void copyLink()}>复制局域网链接</Button>
								</>
							)}
							<Flex justify="space-between" align="center">
								<Button type="link" size="small" onClick={() => void copyLink(true)}>复制本机链接</Button>
								<Button type="text" size="small" icon={<ReloadOutlined />} loading={loading} onClick={refresh}>刷新地址</Button>
							</Flex>
							<Text type="secondary" style={{fontSize: 12}}>本机链接仅供当前电脑访问</Text>
						</>
					)}
				</Flex>
			</Modal>
		</>
	);
}
