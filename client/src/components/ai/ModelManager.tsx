import {useEffect, useState} from "react";
import {Alert, Button, Collapse, Flex, InputNumber, Popconfirm, Progress, Select, Tag, Typography} from "antd";
import {CloudDownloadOutlined, ReloadOutlined} from "@ant-design/icons";
import {aiDevices, type AiDevice, type AiModel, type AiOperation, type AiStatus} from "../../http/ai";
import {errorText} from "./ResultPanel";

type Props = {status: AiStatus; busy: boolean; execute: (op: AiOperation) => void};

const names: Record<string, string> = {auto: "自动", cpu: "CPU", cuda: "CUDA", vulkan: "Vulkan", metal: "Metal"};
const role = {hy18: "轻量翻译", hy7: "高质量翻译", ocr: "文档与图像识别"};
function bytes(n: number) {
	return n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + " GiB" : (n / 1024 ** 2).toFixed(1) + " MiB";
}

export function DownloadProgress({status: {job, models}, busy, execute}: Props) {
	if (!job) return null;
	const model = models.find(m => m.id === job.id);
	if (job.error) return <Alert type="error" showIcon title={job.error} />;
	return <div className="ai-panel">
		<Flex align="center" justify="space-between" wrap gap={8}>
			<span>{model?.name || "推理引擎"} · {job.message} · {bytes(job.done)} {job.total > 0 && "/ " + bytes(job.total)}</span>
			{job.message !== "校验模型文件" && <Button disabled={busy} onClick={() => execute({action: "cancel", id: model?.id || "runtime"})}>取消下载</Button>}
		</Flex>
		{job.total > 0 && <Progress status="active" percent={Math.min(100, Math.floor(job.done * 100 / job.total))} />}
	</div>;
}

export function ModelManager({status, busy, execute, active}: Props & {active: boolean}) {
	const {runtime, models, backends, availableBackends, settings} = status;
	const [draft, setDraft] = useState(settings);
	const [devices, setDevices] = useState<AiDevice[]>([]);
	const [scanning, setScanning] = useState(false);
	const [error, setError] = useState("");
	const [version, setVersion] = useState(0);
	const installed = backends.join(", ");
	const engine = draft.backend;
	const changed = engine !== settings.backend || draft.device !== settings.device ||
		draft.gpuLayers !== settings.gpuLayers || draft.idleSeconds !== settings.idleSeconds;
	const disabled = busy || (!!status.job && !status.job.error);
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
		const loaded = runtime.id === id;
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
				{installed ? <>
					<Button disabled={disabled} type={loaded ? "default" : "primary"}
						onClick={() => execute({action: loaded ? "unload" : "load", id})}>{loaded ? "卸载模型" : "加载模型"}</Button>
					<Button disabled={disabled} onClick={() => execute({action: "verify", id})}>校验</Button>
					<Popconfirm title={"删除 " + name + " 的模型文件？"} description="再次使用时需要重新下载。"
						okText="删除" cancelText="取消" onConfirm={() => execute({action: "remove", id})}>
						<Button danger disabled={disabled || loaded}>删除</Button>
					</Popconfirm>
				</> : <Button type="primary" icon={<CloudDownloadOutlined />} disabled={disabled}
					onClick={() => execute({action: "download", id})}>下载模型</Button>}
			</Flex>
		</div>;
	};

	return <div className="ai-stack">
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
						<Button disabled={disabled || !status.builtinOcr}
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
				<label>GPU 层数<InputNumber aria-label="GPU 层数" disabled={disabled || draft.device === "cpu" || engine === "cpu"}
					placeholder="自动" min={0} max={999} precision={0} value={draft.gpuLayers ?? null}
					onChange={value => setDraft({...draft, gpuLayers: value ?? undefined})} /></label>
				<label>空闲释放（秒）<InputNumber aria-label="空闲释放" min={10} max={3600} precision={0} disabled={disabled}
					value={draft.idleSeconds} onChange={value => setDraft({...draft, idleSeconds: value ?? 120})} /></label>
				<Button disabled={!changed || disabled || scanning || (engine !== "auto" && !backends.includes(engine))} type="primary"
					onClick={() => execute({action: "settings", ...draft})}>保存设置</Button>
				{engine !== "auto" && !backends.includes(engine) && <Button disabled={disabled}
					onClick={() => execute({action: "download", id: "runtime", backend: engine})}>下载 {names[engine]} 引擎</Button>}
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
