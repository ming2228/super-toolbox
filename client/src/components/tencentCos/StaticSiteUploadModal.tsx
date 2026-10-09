import {useEffect, useRef, useState} from "react";
import {Alert, Button, Checkbox, Col, Input, Modal, Progress, Row, Space, Spin, Table, Tabs, Tag, Typography, message} from "antd";
import {FolderOpenOutlined} from "@ant-design/icons";
import SiteHeadersEditor from "./SiteHeadersEditor.tsx";
import {DEFAULT_SITE_HEADERS, normalizeStaticSitePlan, resolveStaticSiteHeaders, type SiteHeaders, type StaticSiteResult} from "../../../../server/src/shared/cosStaticSite.ts";
import {selectedSitePaths} from "../../utils/cosStaticSite.ts";
import {uploadStaticSite} from "../../http/cosStaticSite.ts";

type Selection = {file: File; path: string; headers: SiteHeaders};

function FilePreview({entry}: {entry?: Selection}) {
	const [text, setText] = useState("");
	const [url, setUrl] = useState("");
	useEffect(() => {
		let active = true;
		let objectUrl = "";
		setText(""); setUrl("");
		if (entry) {
			if (entry.file.type.startsWith("image/") || /\.(png|jpg|jpeg|webp|gif|svg|avif|ico)$/i.test(entry.path)) {
				objectUrl = URL.createObjectURL(entry.file); setUrl(objectUrl);
			} else if (/\.(html?|css|js|mjs|cjs|json|map|txt|xml|webmanifest|md)$/i.test(entry.path)) {
				void entry.file.slice(0, 200000).text().then(value => {if (active) setText(value + (entry.file.size > 200000 ? "\n…仅预览前 200 KB" : ""));});
			} else setText("此文件不支持内容预览，将按原内容上传。");
		}
		return () => {active = false; if (objectUrl) URL.revokeObjectURL(objectUrl);};
	}, [entry?.file, entry?.path]);
	if (!entry) return <Typography.Text type="secondary">选择文件查看内容</Typography.Text>;
	return url ? <img src={url} alt={entry.path} style={{maxWidth: "100%", maxHeight: 310, objectFit: "contain"}}/>
		: <pre style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 310, overflow: "auto", margin: 0, fontSize: 12}}>{text}</pre>;
}

export default function StaticSiteUploadModal({open, onClose, connectionId, bucket, region, initialPrefix, onUploaded}: {
	open: boolean; onClose: () => void; connectionId: string; bucket: string; region: string; initialPrefix: string; onUploaded: () => void | Promise<void>;
}) {
	const [entries, setEntries] = useState<Selection[]>([]);
	const [globalHeaders, setGlobalHeaders] = useState<SiteHeaders>({...DEFAULT_SITE_HEADERS});
	const [prefix, setPrefix] = useState(initialPrefix);
	const [cleanup, setCleanup] = useState(false);
	const [selected, setSelected] = useState("");
	const [folderName, setFolderName] = useState("");
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState(0);
	const [result, setResult] = useState<StaticSiteResult>();
	const input = useRef<HTMLInputElement>(null);
	const controller = useRef<AbortController | null>(null);
	const [msg, holder] = message.useMessage();
	useEffect(() => {
		if (open) {
			setEntries([]); setGlobalHeaders({...DEFAULT_SITE_HEADERS}); setPrefix(initialPrefix); setCleanup(false);
			setSelected(""); setFolderName(""); setResult(undefined); setProgress(0);
		}
	}, [open, initialPrefix]);
	useEffect(() => () => controller.current?.abort(), []);
	const entry = entries.find(item => item.path === selected);
	const effective = resolveStaticSiteHeaders(globalHeaders, entry?.headers);
	const outcomes = new Map(result?.files.map(file => [file.path, file]) || []);
	const changed = () => setResult(undefined);
	const choose = (files: File[]) => {
		try {
			const paths = selectedSitePaths(files);
			if (!paths.length) return;
			setEntries(files.map((file, i) => ({file, path: paths[i], headers: {}})));
			setSelected(paths.find(p => p === "index.html") || paths[0]);
			setFolderName(files[0].webkitRelativePath.split("/")[0]);
			changed(); setProgress(0);
		} catch (error) {void msg.error(error instanceof Error ? error.message : "文件夹无效");}
	};
	const upload = async () => {
		try {
			const plan = normalizeStaticSitePlan({connectionId, Bucket: bucket, Region: region, Prefix: prefix, cleanup,
				headers: globalHeaders, files: entries.map(({file, path, headers}) => ({path, size: file.size, headers}))});
			setBusy(true); setProgress(0); setResult(undefined);
			const abort = new AbortController(); controller.current = abort;
			const response = await uploadStaticSite(plan, entries.map(e => e.file), abort.signal, setProgress);
			if (abort.signal.aborted) {void msg.info("已停止后续操作，已完成的覆盖或删除不会回滚"); return;}
			if (!response.success || !response.result) throw new Error(response.message || "网站上传失败");
			setResult(response.result);
			await onUploaded();
		} catch (error) {
			void msg.error(controller.current?.signal.aborted ? "已停止后续操作，已完成的覆盖或删除不会回滚" : error instanceof Error ? error.message : "网站上传失败");
		} finally {setBusy(false); controller.current = null;}
	};
	return <Modal title="上传静态网站" open={open} onCancel={onClose} maskClosable={!busy} closable={!busy} keyboard={!busy}
		width={1120} styles={{body: {maxHeight: "74vh", overflowY: "auto"}}}
		footer={<Space><Button disabled={busy} onClick={onClose}>关闭</Button>
			{busy && <Button danger onClick={() => controller.current?.abort()}>取消上传</Button>}
			<Button type="primary" loading={busy} disabled={!entries.length} onClick={() => void upload()}>{result ? "重新上传网站" : "上传网站"}</Button></Space>}>
		{holder}
		<Space orientation="vertical" size="middle" style={{width: "100%"}}>
			<div><Typography.Text strong>目标存储桶：</Typography.Text>{bucket}<Typography.Text type="secondary">（{region}）</Typography.Text></div>
			<div><Typography.Text strong>上传到目录</Typography.Text><Input disabled={busy} value={prefix} placeholder="例如 html/linear-algebra-lab/；留空上传到桶根目录" onChange={e => {setPrefix(e.target.value); changed();}} style={{marginTop: 6}}/></div>
			<div><input ref={input} type="file" multiple {...{webkitdirectory: ""}} style={{display: "none"}} onChange={e => {choose(Array.from(e.target.files || [])); e.target.value = "";}}/>
				<Button disabled={busy} icon={<FolderOpenOutlined/>} onClick={() => input.current?.click()}>选择打包目录</Button>
				<Typography.Text style={{marginLeft: 12}}>{folderName ? `${folderName} · ${entries.length} 个文件` : "选择 dist 等打包输出目录"}</Typography.Text>
				<div style={{marginTop: 6}}><Typography.Text type="secondary">上传所选文件夹内的内容，保留文件名和子目录，不额外添加最外层文件夹。</Typography.Text></div>
			</div>
			<div><Typography.Text strong>统一自定义 Headers</Typography.Text><div style={{marginTop: 8}}><SiteHeadersEditor value={globalHeaders} disabled={busy} onChange={value => {setGlobalHeaders(value); changed();}}/></div></div>
			<Checkbox disabled={busy} checked={cleanup} onChange={e => {setCleanup(e.target.checked); changed();}}>全部上传成功后删除旧网页资源</Checkbox>
			{cleanup && <Alert type="warning" showIcon title={`清理范围：${bucket}/${prefix.replace(/^\/+/, "") || "（桶根目录）"}`} description="先读取这个目录及子目录中的全部旧对象；全部新文件上传成功后，删除不在新文件列表中的旧对象。同名文件直接覆盖。请确保该目录只存放这个网站的资源。"/>}
			{busy && <div><Progress percent={progress} status="active"/><Spin size="small"/><Typography.Text style={{marginLeft: 10}}>{progress < 100 ? "正在发送网站文件到本地服务…" : "文件已发送，正在读取旧资源、上传到 COS 并执行所选清理…"}</Typography.Text></div>}
			{result && <Alert showIcon type={!result.uploadSuccess || result.cleanupErrors.length ? "warning" : "success"}
				title={result.uploadSuccess ? "网站文件全部上传成功" : "部分文件上传失败，未清理旧资源"}
				description={<div>成功 {result.files.filter(f => f.status === "success").length} / {entries.length} 个文件；{result.cleanupSkipped ? "未执行旧资源清理。" : `已删除 ${result.deletedCount} 个旧对象。`}
					{result.cleanupErrors.length > 0 && <div style={{maxHeight: 100, overflowY: "auto"}}>清理失败 {result.cleanupErrors.length} 项：{result.cleanupErrors.map(e => <div key={e.key}>{e.key}：{e.message}</div>)}</div>}
					</div>}/>}
			{entries.length > 0 && <Row gutter={20}>
				<Col xs={24} lg={11}><Typography.Text strong>文件预览</Typography.Text>
					<Table size="small" rowKey="path" dataSource={entries} pagination={{pageSize: 10, showSizeChanger: false}} style={{marginTop: 8}}
						onRow={row => ({onClick: () => setSelected(row.path), style: {cursor: "pointer", background: selected === row.path ? "rgba(22,119,255,.12)" : undefined}})}
						columns={[
							{title: "相对路径", dataIndex: "path", render: (path: string, row) => <div style={{overflowWrap: "anywhere"}}>{path}{Object.keys(row.headers).length > 0 && <Tag color="blue" style={{marginLeft: 4}}>单独设置</Tag>}{outcomes.get(path) && <div style={{color: outcomes.get(path)?.status === "success" ? "#52c41a" : "#ff4d4f"}}>{outcomes.get(path)?.status === "success" ? "已上传" : outcomes.get(path)?.message}</div>}</div>},
							{title: "大小", width: 80, render: (_, row) => `${(row.file.size / 1024).toFixed(1)} KB`}
						]}/>
				</Col>
				<Col xs={24} lg={13}><Typography.Text strong style={{overflowWrap: "anywhere"}}>{selected}</Typography.Text>
					<Tabs items={[
						{key: "preview", label: "内容预览", children: <FilePreview entry={entry}/>},
						{key: "headers", label: "单独设置 Headers", children: entry && <Space orientation="vertical" style={{width: "100%"}}>
							<Typography.Text type="secondary">同名参数覆盖统一值；删除单独设置后恢复继承。“不设置此头”可取消统一值。</Typography.Text>
							<SiteHeadersEditor value={entry.headers} disabled={busy} allowOmit onChange={headers => {setEntries(prev => prev.map(e => e.path === entry.path ? {...e, headers} : e)); changed();}}/>
							<Typography.Text strong>实际生效的自定义 Headers</Typography.Text>
							{Object.entries(effective).map(([name, value]) => <div key={name} style={{overflowWrap: "anywhere"}}><Typography.Text code>{name}</Typography.Text> {value}</div>)}
							{!Object.keys(effective).length && <Typography.Text type="secondary">无自定义 Headers</Typography.Text>}
						</Space>}
					]}/>
				</Col>
			</Row>}
		</Space>
	</Modal>;
}
