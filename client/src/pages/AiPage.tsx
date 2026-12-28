import {useCallback, useContext, useEffect, useRef, useState} from "react";
import {Alert, App, Badge, Button, Flex, Spin, Tabs, Typography} from "antd";
import {ControlOutlined, ReloadOutlined, ScanOutlined, TranslationOutlined} from "@ant-design/icons";
import {aiStatus, manageAi, type AiOperation, type AiStatus} from "../http/ai";
import {webOrigin} from "../http/apiBase";
import {isLocalRunnerService} from "../http/serviceContext";
import {useKeepAliveActive} from "../layout/keepAliveActive";
import {DownloadProgress, ModelManager} from "../components/ai/ModelManager";
import {OcrTool} from "../components/ai/OcrTool";
import {TranslateTool} from "../components/ai/TranslateTool";
import {errorText} from "../components/ai/ResultPanel";
import {AiCaptureContext} from "../components/ai/captureBridge";
import "./AiPage.css";

export default function AiPage() {
	const active = useKeepAliveActive();
	const {message, modal} = App.useApp();
	const [tab, setTab] = useState("translate");
	const {file} = useContext(AiCaptureContext);
	useEffect(() => { if (file) setTab("ocr"); }, [file]);
	const [status, setStatus] = useState<AiStatus>();
	const [error, setError] = useState("");
	const [working, setWorking] = useState(false);
	const [cancelling, setCancelling] = useState(false);
	const cancelled = useRef(false);
	const [text, setText] = useState("");
	const [revision, setRevision] = useState(0);
	const sequence = useRef(0);

	const refresh = useCallback(async () => {
		const request = ++sequence.current;
		try {
			const next = await aiStatus();
			if (sequence.current !== request) return;
			setError("");
			setStatus(next);
		} catch (e) {
			if (sequence.current === request) setError(errorText(e));
		}
	}, []);
	const interval = working || (status?.job && !status.job.error) ? 1500 : 10000;
	useEffect(() => {
		if (!active) return;
		let stopped = false;
		let timer: number;
		async function poll() {
			await refresh();
			if (!stopped) timer = window.setTimeout(poll, interval);
		}
		void poll();
		return () => { stopped = true; window.clearTimeout(timer); };
	}, [active, interval, refresh]);

	function run(work: (cancelled: () => boolean) => Promise<void>) {
		cancelled.current = false;
		setWorking(true);
		void work(() => cancelled.current).catch(e => message.error(errorText(e))).finally(async () => {
			await refresh();
			setWorking(false);
		});
	}
	async function cancelInference() {
		cancelled.current = true;
		setCancelling(true);
		try {
			await manageAi({action: "cancel", id: status?.runtime.id || "runtime"});
			await refresh();
		} catch (e) {
			message.error(errorText(e));
		} finally {
			setCancelling(false);
		}
	}
	function execute(operation: AiOperation) {
		run(async () => {
			await manageAi(operation);
			if (operation.action === "verify") message.success("模型校验通过");
			if (operation.action === "settings") message.success("推理设置已保存");
		});
	}
	function translate(value: string) {
		const replace = () => {
			setRevision(v => v + 1);
			setText(value);
			setTab("translate");
		};
		if (!text || text === value) replace();
		else modal.confirm({title: "用识别结果替换翻译页的原文？", okText: "替换", cancelText: "取消", onOk: replace});
	}

	const runtime = status?.runtime;
	const busy = working || !!runtime?.busy || cancelling;
	const downloading = !!status?.job && !status.job.error;
	const current = status?.models.find(m => m.id === runtime?.id);
	const tools = {models: status?.models ?? [], busy: busy || downloading, run, manage: () => setTab("manage")};
	return <div className="ai-page">
		<Flex justify="space-between" align="center" gap={10} wrap>
			<Flex wrap align="center" gap={12}>
				<Typography.Title level={4} style={{margin: 0}}>AI 集成</Typography.Title>
				<Typography.Text type="secondary">
					{isLocalRunnerService() ? "本机服务" : "远程服务 " + webOrigin} · 模型在当前服务端运行，原文和图片将发送到该服务
				</Typography.Text>
			</Flex>
			<Button icon={<ReloadOutlined />} onClick={refresh}>刷新状态</Button>
		</Flex>
		{error && <Alert type="error" showIcon title={error} />}
		{!status && !error && <Spin />}
		{status && <>
			<Flex gap={12} wrap align="center">
				<Badge status={busy ? "processing" : current ? "success" : "default"}
					text={busy ? "处理中" : current ? "已加载" : "空闲"} />
				<span>{[current?.name, runtime?.device, runtime?.message].filter(Boolean).join(" · ")}</span>
				{runtime?.busy && !downloading && <Button size="small" loading={cancelling} onClick={cancelInference}>取消推理</Button>}
				{current && !runtime?.busy && <Button size="small" disabled={busy} onClick={() => execute({action: "unload", id: current.id})}>释放内存</Button>}
			</Flex>
			<DownloadProgress status={status} busy={busy} execute={execute} />
			<Tabs activeKey={tab} onChange={setTab} items={[
				{key: "translate", label: "文本翻译", icon: <TranslationOutlined />,
					children: <TranslateTool key={revision} {...tools} text={text} setText={setText} />},
				{key: "ocr", label: "图文识别", icon: <ScanOutlined />,
					children: <OcrTool {...tools} active={active && tab === "ocr"} translate={translate} />},
				{key: "manage", label: "模型管理", icon: <ControlOutlined />,
					children: <ModelManager key={JSON.stringify(status.settings)} status={status} active={active && tab === "manage"} busy={busy} execute={execute} />},
			]} />
		</>}
	</div>;
}
