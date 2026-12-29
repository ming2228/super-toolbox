import {useEffect, useState} from "react";
import {Alert, Button, Collapse, Flex, InputNumber, Popconfirm, Select, Tag, Tooltip, Typography} from "antd";
import {CloudDownloadOutlined, InfoCircleOutlined, ReloadOutlined} from "@ant-design/icons";
import {aiDevices, type AiDevice, type AiModel, type AiOperation, type AiStatus, type DownloadId} from "../../http/ai";
import {errorText} from "./ResultPanel";

type Props = {status: AiStatus; pending: Record<string, string | undefined>; execute: (op: AiOperation) => void};

const names: Record<string, string> = {auto: "自动", cpu: "CPU", cuda: "CUDA", vulkan: "Vulkan", metal: "Metal"};
const role = {hy18: "轻量翻译", hy7: "高质量翻译", ocr: "文档与图像识别"};
function bytes(n: number) {
	if (n < 1024) return n + " B";
	if (n < 1024 ** 2) return (n / 1024).toFixed(1) + " KiB";
	return n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + " GiB" : (n / 1024 ** 2).toFixed(1) + " MiB";
}

function DownloadButton({id, backend, status, pending, execute}: Props & {id: DownloadId; backend?: string}) {
	const job = status.jobs.find(j => j.id === id && (!j.error || !backend || !j.backend || j.backend === backend));
	const label = backend ? "下载 " + (names[backend] ?? backend) + " 引擎" : "下载模型";
	if (!job || job.error) {
		return <Flex vertical gap={6} align="start">
			<Button type="primary" icon={job ? <ReloadOutlined /> : <CloudDownloadOutlined />}
				disabled={!!pending.settings || !!pending[id]} loading={pending[id] === "download"}
				onClick={() => execute({action: "download", id, backend})}>
				{job ? "重试下载" : label}
			</Button>
			{job && <Typography.Text type="danger" role="alert" className="ai-source">{job.error}</Typography.Text>}
		</Flex>;
	}
	const verifying = job.message.includes("校验");
	const percent = job.total > 0 ? Math.min(100, Math.floor(job.done * 100 / job.total)) : undefined;
	const detail = <>
		<div>{job.message}</div>
		{job.file && !job.message.includes(job.file) && <div>{job.file}</div>}
		<div>{bytes(job.done)}{job.total > 0 && " / " + bytes(job.total)}</div>
	</>;
	return <Flex gap={8} wrap>
		<Tooltip title={detail}>
			<Button className="ai-progress" aria-disabled="true"
				style={{backgroundSize: (percent ?? 0) + "% 100%"}}>
				{backend && (names[backend] ?? backend) + " "}{verifying ? "校验中" : "下载中"}{percent != null && " " + percent + "%"}
			</Button>
		</Tooltip>
		{!verifying && <Button loading={!!pending["cancel-" + id]}
			onClick={() => execute({action: "cancel", scope: "download", id})}>取消下载</Button>}
	</Flex>;
}

export function ModelManager({status, pending, execute, active}: Props & {active: boolean}) {
	const {runtimes, jobs, models, backends, availableBackends, settings} = status;
	const [draft, setDraft] = useState(settings);
	const [devices, setDevices] = useState<AiDevice[]>([]);
	const [scanning, setScanning] = useState(false);
	const [error, setError] = useState("");
	const [version, setVersion] = useState(0);
	const installed = backends.join(", ");
	const engine = draft.backend;
	const changed = engine !== settings.backend || draft.device !== settings.device ||
		draft.gpuLayers !== settings.gpuLayers || draft.idleSeconds !== settings.idleSeconds;
	const disabled = !!pending.settings;
	const running = runtimes.some(r => r.busy || r.queued) || jobs.some(j => !j.error) || Object.values(pending).some(Boolean);
	const engineJob = jobs.find(j => j.id === "runtime");
	const needsEngine = engine !== "auto" && !backends.includes(engine);
	const downloadBackend = engineJob?.error && needsEngine ? engine : engineJob?.backend ?? engine;
	const canRelease = runtimes.filter(r => !r.busy && !r.queued && !pending[r.id] && !disabled);
	const controls = {status, pending, execute};
	useEffect(() => {
		if (!active || disabled) return;
		let current = true;
		setScanning(true);
		setError("");
		void aiDevices().then(list => {
			if (current) setDevices(list);
		}).catch(e => {
			if (current) setError(errorText(e));
		}).finally(() => {
			if (current) setScanning(false);
		});
		return () => { current = false; };
	}, [installed, version, disabled, active]);

	const modelCard = ({id, name, size, source, installed}: AiModel) => {
		const runtime = runtimes.find(r => r.id === id);
		const loaded = !!runtime;
		const locked = disabled || !!pending[id] || !!runtime?.busy || !!runtime?.queued;
		const downloading = jobs.some(j => j.id === id && !j.error);
		return <div className="ai-panel" key={id}>
			<Flex justify="space-between" wrap gap={6}>
				<Typography.Text strong>{name}</Typography.Text>
				<Tag color={loaded ? "green" : installed ? "blue" : undefined}>
					{loaded ? "已加载" : installed ? "已安装" : "未安装"}
				</Tag>
			</Flex>
			<span>{role[id]} · {bytes(size)}</span>
			<Typography.Text type="secondary" className="ai-source">{source}</Typography.Text>
			<Flex gap={8} wrap style={{marginTop: "auto"}}>
				{installed && !downloading ? <>
					<Button disabled={locked} loading={pending[id] === "load" || pending[id] === "unload"} type={loaded ? "default" : "primary"}
						onClick={() => execute({action: loaded ? "unload" : "load", id})}>{loaded ? "释放内存" : "加载模型"}</Button>
					{pending[id] === "load" && !runtime?.busy && <Button loading={!!pending["cancel-" + id]}
						onClick={() => execute({action: "cancel", scope: "inference", id})}>取消加载</Button>}
					<Button disabled={locked} loading={pending[id] === "verify"}
						onClick={() => execute({action: "verify", id})}>{pending[id] === "verify" ? "校验中" : "校验"}</Button>
					<Popconfirm title={"删除 " + name + " 的模型文件？"} description="再次使用时需要重新下载。"
						okText="删除" cancelText="取消" onConfirm={() => execute({action: "remove", id})}>
						<Button danger disabled={locked || loaded}>删除</Button>
					</Popconfirm>
				</> : <DownloadButton id={id} {...controls} />}
			</Flex>
		</div>;
	};

	return <div className="ai-stack">
		{runtimes.length > 0 && <div className="ai-panel ai-runtimes">
			<Flex align="center" justify="space-between" gap={8} wrap>
				<Typography.Text strong>已加载模型</Typography.Text>
				<Tooltip title={canRelease.length < runtimes.length ? "只释放空闲模型，正在处理的任务不受影响" : undefined}>
					<Button disabled={!canRelease.length} onClick={() => {
						for (const {id} of canRelease) execute({action: "unload", id});
					}}>全部释放</Button>
				</Tooltip>
			</Flex>
			{runtimes.map(({id, device, busy, message, queued}) => <Flex key={id} align="center" wrap gap={8}>
				<Tag color={busy ? "processing" : "green"}>{busy ? "处理中" : "已加载"}</Tag>
				<span style={{flex: "1 1 180px"}}>{[models.find(m => m.id === id)?.name ?? id,
					device, message, queued ? "排队 " + queued : ""].filter(Boolean).join(" · ")}</span>
				{busy && <Button loading={!!pending["cancel-" + id]}
					onClick={() => execute({action: "cancel", scope: "inference", id})}>取消推理</Button>}
				<Button disabled={!canRelease.some(r => r.id === id)} loading={pending[id] === "unload"}
					onClick={() => execute({action: "unload", id})}>释放内存</Button>
			</Flex>)}
		</div>}
		<Collapse defaultActiveKey={["ocr", "translation"]} items={[
			{key: "ocr", label: "OCR", children: <div className="ai-grid">
				<div className="ai-panel">
					<Flex justify="space-between" wrap gap={6}>
						<Typography.Text strong>PP-OCRv6 Medium（中等）</Typography.Text>
						<Tag color="cyan">内置</Tag>
					</Flex>
					<span>截图文字识别 · 66.3 MiB</span>
					<Typography.Text type="secondary">{status.builtinOcr
						? "随桌面 App 安装，截图识别时自动使用。"
						: "仅随桌面 App 提供，当前服务无法校验。"}</Typography.Text>
					<Flex style={{marginTop: "auto"}}>
						<Button disabled={disabled || !status.builtinOcr} loading={pending["ppocr-v6"] === "verify"}
							onClick={() => execute({action: "verify", id: "ppocr-v6"})}>校验</Button>
					</Flex>
				</div>
				{models.filter(m => m.id === "ocr").map(modelCard)}
			</div>},
			{key: "translation", label: "翻译", children: <div className="ai-grid">
				{models.filter(m => m.id !== "ocr").map(modelCard)}
			</div>},
		]} />
		<Typography.Text type="secondary" className="ai-source">服务端目录 · {status.path}</Typography.Text>
		<div className="ai-panel">
			<Flex align="center" justify="space-between" wrap gap={8}>
				<Typography.Text strong>推理设置</Typography.Text>
				<Button icon={<ReloadOutlined />} disabled={disabled} loading={scanning} onClick={() => setVersion(v => v + 1)}>重新检测设备</Button>
			</Flex>
			<Flex gap={16} wrap align="end">
				<label>推理引擎<Select aria-label="推理引擎" style={{width: 165}} value={engine} disabled={disabled}
					options={["auto", ...availableBackends].map(value => ({value, label: names[value] ?? value}))}
					onChange={backend => setDraft({...draft, backend, device: "auto"})} /></label>
				<label>计算设备<Select aria-label="计算设备" style={{width: 245}} value={draft.device} disabled={disabled}
					onChange={device => setDraft({...draft, device})} options={[
						{value: "auto", label: "自动选择"}, {value: "cpu", label: "仅 CPU"},
						{value: "multi", label: "多 GPU", disabled: engine === "cpu"},
						...devices.filter(d => engine === "auto" || d.id.startsWith(engine + ":")).map(d => ({value: d.id, label: d.name})),
					]} /></label>
				<label><span>GPU 层数 <Tooltip title="留空为自动，由推理引擎决定分配方式。0 表示纯 CPU 推理。正数指定交给 GPU 计算的模型层数，层数越多通常占用的显存越多，显存不足时可调低。">
					<InfoCircleOutlined tabIndex={0} aria-label="GPU 层数说明" />
				</Tooltip></span><InputNumber aria-label="GPU 层数" disabled={disabled || draft.device === "cpu" || engine === "cpu"}
					placeholder="自动" min={0} max={999} precision={0} value={draft.gpuLayers ?? null}
					onChange={value => setDraft({...draft, gpuLayers: value ?? undefined})} /></label>
				<label>空闲释放（秒）<InputNumber aria-label="空闲释放" min={10} max={3600} precision={0} disabled={disabled}
					value={draft.idleSeconds} onChange={value => setDraft({...draft, idleSeconds: value ?? 120})} /></label>
				<Button disabled={!changed || running || scanning || needsEngine} type="primary"
					onClick={() => execute({action: "settings", ...draft})}>保存设置</Button>
				{(engineJob || needsEngine) &&
					<DownloadButton {...controls} id="runtime" backend={downloadBackend} />}
			</Flex>
			<Typography.Text type="secondary">已安装引擎 · {installed || "无"}。下载模型时会自动准备推理引擎。</Typography.Text>
			{error && <Alert type="warning" showIcon title={error} />}
			{devices.map(d => <div key={d.id}>
				<Flex wrap align="center" gap={8}>
					<span>{d.name}</span>
					{d.freeMB != null && d.totalMB != null && <Typography.Text type="secondary">
						可用 {d.freeMB} / {d.totalMB} MiB
					</Typography.Text>}
				</Flex>
			</div>)}
			{!devices.length && !scanning && !error && <Typography.Text type="secondary">未检测到 GPU。请确认已安装适用的推理引擎和驱动。</Typography.Text>}
		</div>
	</div>;
}
