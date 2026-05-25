import {useEffect, useRef, useState} from "react";
import {Button, Flex, Modal, Space, Spin, Typography, message} from "antd";
import {
	JSON_PREVIEW_INLINE_LIMIT,
	formatJsonPreviewAsync,
	openTextInNewTab
} from "../../utils/jsonFormatAsync.ts";

interface Props {
	/** 用于标题与 valueRef 查找 */
	itemKey: string;
	valueRef: React.RefObject<Record<string, string>>;
	onClose: () => void;
}

export default function JsonPreviewModal({itemKey, valueRef, onClose}: Props) {
	const raw = valueRef.current[itemKey] ?? "";
	const areaRef = useRef<HTMLTextAreaElement>(null);
	const [open, setOpen] = useState(true);
	const [loading, setLoading] = useState(true);
	const [truncated, setTruncated] = useState(false);
	const [ready, setReady] = useState(false);
	const tooLarge = raw.length > JSON_PREVIEW_INLINE_LIMIT;

	useEffect(() => {
		if (tooLarge) {
			setLoading(false);
			return;
		}
		let cancelled = false;
		setLoading(true);
		setReady(false);
		formatJsonPreviewAsync(raw)
			.then((res) => {
				if (cancelled) return;
				if (areaRef.current) areaRef.current.value = res.text;
				setTruncated(res.truncated);
				setReady(true);
			})
			.catch(() => {
				if (cancelled) return;
				const fallback = raw.length > 80_000 ? `${raw.slice(0, 80_000)}\n…(已截断)` : raw;
				if (areaRef.current) areaRef.current.value = fallback;
				setTruncated(raw.length > 80_000);
				setReady(true);
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [raw, tooLarge]);

	const openExternal = async () => {
		try {
			if (tooLarge) {
				openTextInNewTab(raw);
				return;
			}
			const res = await formatJsonPreviewAsync(raw, 2_000_000);
			openTextInNewTab(res.text);
		} catch {
			message.error("无法打开新标签页");
		}
	};

	return (
		<Modal
			open={open}
			title={`JSON：${itemKey}`}
			footer={null}
			width={720}
			onCancel={() => setOpen(false)}
			afterOpenChange={(visible) => {
				if (!visible) onClose();
			}}
		>
			{tooLarge ? (
				<Space orientation="vertical" style={{width: "100%"}}>
					<Typography.Text type="secondary">
						内容约 {(raw.length / 1024).toFixed(0)} KB，在页面内预览会卡顿。请在新标签页中查看完整 JSON。
					</Typography.Text>
					<Button type="primary" onClick={() => void openExternal()}>
						在新标签页打开
					</Button>
				</Space>
			) : (
				<Space orientation="vertical" style={{width: "100%"}} size="small">
					{loading && (
						<Flex justify="center" style={{padding: 24}}>
							<Spin />
							<Typography.Text type="secondary" style={{marginLeft: 8}}>格式化中…</Typography.Text>
						</Flex>
					)}
					<textarea
						ref={areaRef}
						readOnly
						rows={18}
						style={{
							width: "100%",
							boxSizing: "border-box",
							fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
							fontSize: 12,
							lineHeight: 1.45,
							borderRadius: 6,
							border: "1px solid #424242",
							background: "#141414",
							color: "rgba(255,255,255,0.85)",
							resize: "vertical",
							display: loading ? "none" : "block"
						}}
					/>
					{ready && truncated && (
						<Typography.Text type="warning">仅显示前 80KB 美化结果</Typography.Text>
					)}
					{ready && (
						<Button onClick={() => void openExternal()}>在新标签页打开完整内容</Button>
					)}
				</Space>
			)}
		</Modal>
	);
}
