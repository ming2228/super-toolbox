import {visiblePoll} from "../utils/visiblePoll.ts";
import {useCallback, useContext, useEffect, useRef, useState} from "react";
import {Alert, App, Button, Flex, Spin, Tabs, Typography} from "antd";
import {ControlOutlined, ReloadOutlined, ScanOutlined, TranslationOutlined} from "@ant-design/icons";
import {aiStatus, manageAi, type AiOperation, type AiStatus, type ModelId} from "../http/ai";
import {webOrigin} from "../http/apiBase";
import {isLocalRunnerService} from "../http/serviceContext";
import {useKeepAliveActive} from "../layout/keepAliveActive";
import {ModelManager} from "../components/ai/ModelManager";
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
	const [pending, setPending] = useState<Record<string, string | undefined>>({});
	const runs = useRef<Partial<Record<ModelId, {controller: AbortController; requestId: string}>>>({});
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
	const interval = Object.values(pending).some(Boolean) || status?.jobs.some(j => !j.error) ||
		status?.runtimes.some(r => r.busy || r.queued) ? 1500 : 10000;
	useEffect(() => {
		if (!active) return;
		return visiblePoll(refresh, interval);
	}, [active, interval, refresh]);

	async function track(key: string, action: string, work: () => Promise<void>) {
		setPending(prev => ({...prev, [key]: action}));
		try {
			await work();
		} catch (e) {
			message.error(errorText(e));
		} finally {
			await refresh();
			setPending(prev => ({...prev, [key]: undefined}));
		}
	}
	function run(id: ModelId, work: (signal: AbortSignal, requestId: string) => Promise<void>, action: "inference" | "load" = "inference") {
		if (runs.current[id]) return;
		const controller = new AbortController();
		const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
			b => b.toString(16).padStart(2, "0")).join("");
		runs.current[id] = {controller, requestId};
		void track(id, action, () => work(controller.signal, requestId)).finally(() => {
			delete runs.current[id];
		});
	}
	function execute(operation: AiOperation) {
		if (operation.action === "load") {
			const {id} = operation;
			run(id, async (signal, requestId) => {
				try {
					await manageAi({action: "load", id, requestId}, signal);
				} catch (e) {
					if (!signal.aborted) throw e;
				}
			}, "load");
			return;
		}
		const key = operation.action === "settings" ? "settings" :
			operation.action === "cancel" ? "cancel-" + operation.id : operation.id;
		if (operation.action === "cancel" && operation.scope === "inference") {
			const local = runs.current[operation.id];
			if (local) {
				local.controller.abort();
				message.info(pending[operation.id] === "load" ? "已取消加载模型" : "已取消推理");
				operation = {...operation, requestId: local.requestId};
			}
		}
		void track(key, operation.action, async () => {
			await manageAi(operation);
			if (operation.action === "verify") message.success("模型校验通过");
			if (operation.action === "settings") message.success("推理设置已保存");
		});
	}
	function translate(value: string) {
		if (pending.hy18 === "inference" || pending.hy7 === "inference") {
			message.info("请等待当前翻译完成或先取消推理");
			return;
		}
		const replace = () => {
			setRevision(v => v + 1);
			setText(value);
			setTab("translate");
		};
		if (!text || text === value) replace();
		else modal.confirm({title: "用识别结果替换翻译页的原文？", okText: "替换", cancelText: "取消", onOk: replace});
	}

	const tools = {
		models: status?.models ?? [], run, manage: () => setTab("manage"),
		blocked: (id: ModelId) => !!pending.settings || !!pending[id] || !!pending["cancel-" + id] ||
			!!status?.jobs.some(job => job.id === id && !job.error),
		running: (id: ModelId) => pending[id] === "inference",
		cancelling: (id: ModelId) => !!pending["cancel-" + id],
		cancel: (id: ModelId) => execute({action: "cancel", scope: "inference", id}),
	};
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
			<Tabs activeKey={tab} onChange={setTab} items={[
				{key: "translate", label: "文本翻译", icon: <TranslationOutlined />,
					children: <TranslateTool key={revision} {...tools} text={text} setText={setText} />},
				{key: "ocr", label: "图文识别", icon: <ScanOutlined />,
					children: <OcrTool {...tools} active={active && tab === "ocr"} translate={translate} />},
				{key: "manage", label: "模型管理", icon: <ControlOutlined />,
					children: <ModelManager key={JSON.stringify(status.settings)} status={status} active={active && tab === "manage"} pending={pending} execute={execute} />},
			]} />
		</>}
	</div>;
}
