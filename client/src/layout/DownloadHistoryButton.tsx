import {usesLocalService} from "../http/serviceContext.ts";
import {isDesktopApp} from "../http/apiBase.ts";
import {useEffect, useRef, useState} from "react";
import {Alert, App, Button, Drawer, Empty, Flex, Popconfirm, Tooltip, Typography} from "antd";
import {DownloadOutlined} from "@ant-design/icons";
import downloads, {type DownloadRecord} from "../http/appDownloads.ts";
import {
	browserDownloadLimit, browserDownloads, browserDownloadsChanged, clearBrowserDownloads, type BrowserDownload,
} from "../utils/browserDownloads.ts";
import {copyToClipboard} from "../utils/utils.ts";
import {DownloadHistory, pageSize} from "./downloadHistory.ts";

const {Text} = Typography;
const labels = {download: "下载", export: "导出", batch: "批量下载", image: "图片"};
const notice = {placement: "topRight", duration: 8, pauseOnHover: true} as const;

function fileSize(bytes: number) {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let index = 0;
	while (bytes >= 1024 && index < units.length - 1) {
		bytes /= 1024;
		index++;
	}
	return bytes.toLocaleString("zh-CN", {maximumFractionDigits: 2}) + " " + units[index];
}

function DownloadDetails({record, history = false}: {record: DownloadRecord; history?: boolean}) {
	const {message} = App.useApp();
	const access = async (action: "open" | "reveal") => {
		const res = await downloads[action](record.id);
		if (!res.success) message.error(res.message || "无法访问文件");
	};
	const copy = async () => {
		try {
			await copyToClipboard(record.path);
			message.success("已复制文件路径");
		} catch {
			message.error("复制文件路径失败");
		}
	};
	const directory = record.path.slice(0, -record.name.length);
	return (
		<Flex vertical gap={4} style={{minWidth: 0}}>
			<Text strong ellipsis={{tooltip: record.name}}>{record.name}</Text>
			<Text type="secondary" ellipsis={{tooltip: directory}}>{directory}</Text>
			<Text type="secondary">
				{fileSize(record.size)}
				{history && ` · ${labels[record.kind]} · ${new Date(record.createdAt).toLocaleString("zh-CN")}`}
			</Text>
			<Flex gap={8} wrap style={{marginTop: 4}}>
				<Button size="small" type="primary" onClick={() => access("open")}>打开文件</Button>
				<Button size="small" onClick={() => access("reveal")}>查看文件位置</Button>
				<Button size="small" onClick={copy}>复制路径</Button>
			</Flex>
		</Flex>
	);
}

export function DownloadHistoryButton({collapsed}: {collapsed: boolean}) {
	const desktop = isDesktopApp();
	const {notification, message} = App.useApp();
	const [visibleCount, setVisibleCount] = useState(pageSize);
	const [open, setOpen] = useState(false);
	const [directory, setDirectory] = useState("");
	const [records, setRecords] = useState<(DownloadRecord | BrowserDownload)[]>([]);
	const [error, setError] = useState("");
	const [moreError, setMoreError] = useState("");
	const [loadingMore, setLoadingMore] = useState(false);
	const [hasOlder, setHasOlder] = useState(false);
	const history = useRef(new DownloadHistory());
	const batchNoticeId = useRef(0);
	const retry = useRef<() => void>(() => {});

	useEffect(() => {
		if (desktop || !open) return;
		const refresh = () => setRecords(browserDownloads());
		refresh();
		window.addEventListener(browserDownloadsChanged, refresh);
		window.addEventListener("storage", refresh);
		return () => {
			window.removeEventListener(browserDownloadsChanged, refresh);
			window.removeEventListener("storage", refresh);
		};
	}, [desktop, open]);

	useEffect(() => {
		if (!desktop) return;
		let stopped = false;
		let timer: number;
		let polling = false;
		function notify(latest: DownloadRecord | undefined, count = 1) {
			if (!latest) return;
			const grouped = count > 1;
			const batch = grouped || latest.kind === "batch" || latest.kind === "image";
			if (batch) batchNoticeId.current = latest.id;
			notification.success({
				...notice,
				key: batch ? "download-batch" : "download-" + latest.id,
				title: grouped ? `已下载 ${count} 个文件` : latest.kind === "export" ? "导出完成" : "下载完成",
				description: <>
					{grouped && <Text type="secondary">最近保存的文件</Text>}
					<DownloadDetails record={latest} />
				</>,
				actions: grouped && <Button size="small" onClick={() => setOpen(true)}>查看下载记录</Button>,
			});
		}

		async function poll() {
			if (polling || stopped) return;
			window.clearTimeout(timer);
			polling = true;
			const current = history.current;
			let latest: DownloadRecord | undefined;
			let count = 0;
			while (!stopped && current === history.current) {
				const initial = current.cursor === undefined;
				const res = await downloads.list(initial ? {limit: pageSize} : {limit: pageSize, after: current.cursor});
				if (stopped || current !== history.current) break;
				if (!res.success) {
					setError(res.message || "读取下载记录失败");
					break;
				}
				setError("");
				setDirectory(res.result.directory);
				const fresh = current.applyPage(res.result);
				if (fresh.length) {
					count += fresh.length;
					latest = fresh[0];
				}
				setRecords(current.records);
				if (initial) setHasOlder(current.before !== undefined);
				if (initial || !res.result.hasMore) break;
			}
			polling = false;
			if (stopped) return;
			if (current !== history.current) void poll();
			else {
				notify(latest, count);
				if (usesLocalService()) timer = window.setTimeout(poll, 2000);
			}
		}
		retry.current = poll;

		const completed = (event: Event) => {
			notify(history.current.receive([(event as CustomEvent<DownloadRecord>).detail])[0]);
			setRecords(history.current.records);
		};
		const failed = (event: Event) => notification.error({
			...notice, title: "下载失败", description: (event as CustomEvent<string>).detail,
		});
		window.addEventListener("super-toolbox-download", completed);
		window.addEventListener("super-toolbox-download-error", failed);
		void poll();
		return () => {
			stopped = true;
			window.clearTimeout(timer);
			window.removeEventListener("super-toolbox-download", completed);
			window.removeEventListener("super-toolbox-download-error", failed);
		};
	}, [desktop, notification]);

	async function loadMore() {
		if (loadingMore) return;
		const current = history.current;
		if (!desktop || current.before === undefined || records.length >= visibleCount + pageSize) {
			setVisibleCount(count => count + pageSize);
			return;
		}
		setLoadingMore(true);
		const res = await downloads.list({limit: pageSize, before: current.before});
		if (current !== history.current) return;
		setLoadingMore(false);
		if (!res.success) {
			setMoreError(res.message || "读取更早的下载记录失败");
			return;
		}
		setMoreError("");
		current.applyPage(res.result, true);
		setHasOlder(current.before !== undefined);
		setRecords(current.records);
		setVisibleCount(count => count + pageSize);
	}

	async function clear() {
		if (!desktop) {
			try {
				clearBrowserDownloads();
				setRecords([]);
			} catch {
				message.error("清空下载记录失败");
			}
			return;
		}
		const res = await downloads.clear();
		if (!res.success) {
			message.error(res.message || "清空下载记录失败");
			return;
		}
		const cursor = res.result.cursor;
		if (batchNoticeId.current <= cursor) notification.destroy("download-batch");
		for (const item of history.current.records) {
			if (item.id <= cursor) notification.destroy("download-" + item.id);
		}
		history.current = history.current.afterClear(cursor);
		setRecords(history.current.records);
		setError("");
		setMoreError("");
		setHasOlder(false);
		setLoadingMore(false);
		setVisibleCount(pageSize);
		retry.current();
	}

	return (
		<>
			<Tooltip title="下载记录" placement={collapsed ? "right" : "top"}>
				<Button type="text" aria-label="下载记录" icon={<DownloadOutlined />} onClick={() => setOpen(true)} />
			</Tooltip>
			<Drawer title="下载记录" size={480} open={open} onClose={() => setOpen(false)} destroyOnHidden
				extra={
					<Popconfirm title="清空下载记录？" description="已下载的文件会保留。" onConfirm={clear}
						okText="清空" cancelText="取消" disabled={!records.length}>
						<Button disabled={!records.length}>清空记录</Button>
					</Popconfirm>
				}
			>
				<Flex vertical gap={12}>
					{!desktop && <Text type="secondary">
						仅记录本工具在当前浏览器发起的最近 {browserDownloadLimit} 次下载。请在浏览器下载列表中确认文件是否已保存。
					</Text>}
					{directory && <Text type="secondary" style={{overflowWrap: "anywhere"}}>下载目录　{directory}</Text>}
					{error && <Alert type="warning" showIcon title={error}
						action={<Button size="small" onClick={() => retry.current()}>重试</Button>} />}
					{!error && !records.length && <Empty description="暂无下载记录" />}
					{records.slice(0, visibleCount).map((record, index) => (
						<div key={"id" in record ? record.id : index} style={{borderTop: "1px solid #ffffff1f", paddingTop: 12}}>
							{"id" in record ? <DownloadDetails record={record} history /> :
								<Flex vertical gap={4}>
									<Text strong ellipsis={{tooltip: record.name}}>{record.name}</Text>
									<Text type="secondary">已发起 · {new Date(record.createdAt).toLocaleString("zh-CN")}</Text>
								</Flex>}
						</div>
					))}
					{moreError && <Alert type="warning" showIcon title={moreError} />}
					{(records.length > visibleCount || hasOlder) &&
						<Button loading={loadingMore} onClick={loadMore}>{moreError ? "重试加载" : "显示更多"}</Button>}
				</Flex>
			</Drawer>
		</>
	);
}
