import {createContext, useContext, useEffect, useRef, useState, type ReactNode} from "react";
import {useKeepAliveActive} from "../../layout/keepAliveActive";
import {isLocalRunnerService} from "../../http/serviceContext";
import type {Grant} from "../../http/projectRunner";
import {Alert, App, Button, Drawer, Divider, Modal, Flex, Progress, Select, Spin, Tag, Typography} from "antd";
import {ToolOutlined, DownloadOutlined, FolderOpenOutlined, PlusOutlined, ReloadOutlined, SearchOutlined} from "@ant-design/icons";
import {envApi, type EnvJob, type EnvState, type EnvTool, type ToolKind} from "../../http/runnerEnvironment";
import EnvironmentDialog, {toolNames, type DownloadChoice, type EnvDialog} from "./EnvironmentDialog";

const {Text} = Typography;

export function bytes(value: number) {
	if (value < 1000) return Math.round(value) + " B";
	if (value < 1_000_000) return (value / 1000).toFixed(1) + " KB";
	if (value < 1_000_000_000) return (value / 1_000_000).toFixed(1) + " MB";
	return (value / 1_000_000_000).toFixed(1) + " GB";
}

export function JobStatus({job, busy, onCancel}: {
	job: EnvJob;
	busy: boolean;
	onCancel: () => void;
}) {
	const last = useRef<{done: number; time: number}>(undefined);
	const [speed, setSpeed] = useState<number>();
	const download = job.kind === "download";
	useEffect(() => {
		if (!download || job.status !== "running") return;
		const now = performance.now();
		const previous = last.current;
		if (previous && now > previous.time) setSpeed(Math.max(0, job.done - previous.done) * 1000 / (now - previous.time));
		last.current = {done: job.done, time: now};
	}, [job, download]);

	const source = download && job.source ? "下载源　" + job.source : undefined;
	if (job.status !== "running") return <Alert showIcon
		type={job.status === "cancelled" ? "info" : job.status}
		description={source}
		title={job.message || job.phase} />;
	const amount = download || job.kind === "storage" ? bytes : (value: number) => value + " 个目录";
	return <Flex vertical gap={4} role="status">
		{source && <Text type="secondary">{source}</Text>}
		<Flex align="center" gap={8} wrap>
			<Spin size="small" />
			<Text>{job.phase}</Text>
			<Text type="secondary" style={{flex: "1 1 180px"}}>
				{amount(job.done)}{job.total ? " / " + amount(job.total) : ""}
				{download && speed !== undefined && job.done > 0 && job.done !== job.total && " · " + bytes(speed) + "/s"}
			</Text>
			{job.canCancel && <Button size="small" onClick={onCancel} loading={busy}>取消任务</Button>}
		</Flex>
		{!!job.total && <Progress size="small" status="active" percent={Math.min(100, Math.floor(job.done * 100 / job.total))} />}
	</Flex>;
}

type EnvironmentContextValue = {
	editable: boolean;
	revision: number;
	manage: (kind?: ToolKind, version?: string) => void;
};
const EnvironmentContext = createContext<EnvironmentContextValue>({editable: false, revision: 0, manage: () => {}});
export const useEnvironment = () => useContext(EnvironmentContext);

export function EnvironmentButton() {
	const {manage} = useEnvironment();
	return <Button type="text" aria-label="构建工具管理" title="构建工具管理" icon={<ToolOutlined />} onClick={() => manage()} />;
}

export default function EnvironmentManager({access, children}: {access: "root" | Grant; children: ReactNode}) {
	const [removal, setRemoval] = useState<EnvTool>();
	const [removalFailed, setRemovalFailed] = useState(false);
	const {notification} = App.useApp();
	const notified = useRef<string>(undefined);
	const active = useKeepAliveActive();
	const editable = access === "root" || access === "full";
	const localRoot = access === "root" && isLocalRunnerService();
	const [open, setOpen] = useState(false);
	const [revision, setRevision] = useState(0);
	const [kind, setKind] = useState<ToolKind>("jdk");
	const [state, setState] = useState<EnvState>();
	const [dialog, setDialog] = useState<EnvDialog>();
	const [downloads, setDownloads] = useState<Partial<Record<ToolKind, DownloadChoice & {id?: string}>>>({});
	const [readError, setReadError] = useState("");
	const [busy, setBusy] = useState(false);
	const [dismissed, setDismissed] = useState<string>();
	const job = state?.job;
	const retryKind = job?.kind === "download" && job.status === "error"
		? (["jdk", "maven"] as const).find(key => downloads[key]?.id === job.id) : undefined;
	const running = job?.status === "running";
	const disabled = busy || running;
	const loaded = !!state || !!readError;
	const tools = state?.tools.filter(tool => tool.kind === kind) ?? [];

	function manage(kind?: ToolKind, version?: string) {
		if (kind) setKind(kind);
		if (!running) setState(undefined);
		setReadError("");
		setDialog(version ? {action: "download", version} : undefined);
		setOpen(true);
	}

	useEffect(() => {
		if (!active) {
			setOpen(false);
			setDialog(undefined);
			setRemoval(undefined);
		}
	}, [active]);

	useEffect(() => {
		if (active && readError) notification.error({
			key: "build-tools-read", title: "读取构建工具失败", description: readError, placement: "topRight",
		});
	}, [active, readError, notification]);

	useEffect(() => {
		if (!active || job?.status !== "error" || job.id === dismissed || job.id === notified.current) return;
		notified.current = job.id;
		notification.error({
			key: "build-tools-job", placement: "topRight",
			title: job.kind === "download" ? "工具下载失败" : "工具扫描失败",
			description: <Flex vertical gap={4}>
				{job.source && <Text type="secondary">下载源　{job.source}</Text>}
				{job.message || job.phase}
			</Flex>,
			duration: retryKind ? 0 : 8,
			actions: retryKind && <Button size="small" onClick={() => {
				notification.destroy("build-tools-job");
				setOpen(true);
				setKind(retryKind);
				setDialog({action: "download"});
			}}>重新选择下载源</Button>,
		});
	}, [active, job, dismissed, retryKind, notification]);

	useEffect(() => {
		if (running || dialog || removal || !active) notification.destroy("build-tools-job");
	}, [running, dialog, removal, active, notification]);

	useEffect(() => () => notification.destroy("build-tools-job"), [notification]);

	// 关闭抽屉后继续跟踪正在运行的任务，完成时同步刷新启动配置和导入预览。
	useEffect(() => {
		if (state && !running) setRevision(value => value + 1);
	}, [state, running]);

	// 任务运行期间串行轮询。用户操作开始后忽略旧请求，避免覆盖操作结果。
	useEffect(() => {
		if (!active || busy || (!running && (!open || loaded))) return;
		let cancelled = false;
		async function refresh() {
			const response = await envApi.list();
			if (cancelled) return;
			if (response.success) {
				// 打开抽屉时忽略之前已结束的任务，避免把其他账号的旧结果显示为当前提示。
				if (!state && response.result.job?.status !== "running") setDismissed(response.result.job?.id);
				setState(response.result);
				setReadError("");
			} else {
				setReadError(response.message || "无法读取运行环境");
				if (running) timer = window.setTimeout(refresh, 5000);
			}
		}
		let timer = window.setTimeout(refresh, state ? 1000 : 0);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [active, open, state, loaded, running, busy]);

	async function apply(request: ReturnType<typeof envApi.list>) {
		setBusy(true);
		setReadError("");
		const response = await request;
		setBusy(false);
		if (response.success) {
			if (!running) setDismissed(job?.id);
			setState(response.result);
		}
		else if (state) notification.error({title: "构建工具操作失败", description: response.message || "请重试", placement: "topRight"});
		else setReadError(response.message || "无法读取运行环境");
	}

	async function removeTool() {
		if (!removal || !editable || busy) return;
		setBusy(true);
		setRemovalFailed(false);
		const response = await (removal.managed ? envApi.delete(removal) : envApi.remove(removal.id));
		setBusy(false);
		if (!response.success) {
			setRemovalFailed(true);
			notification.error({title: removal.managed ? "删除失败" : "移除失败", description: response.message || "请刷新后重试", placement: "topRight"});
			return;
		}
		setDismissed(job?.id);
		setState(response.result);
		setRemoval(undefined);
	}

	return <EnvironmentContext.Provider value={{editable, revision, manage}}>
		{children}
		<Drawer title="构建工具管理" open={active && open} size="min(820px, 95vw)" zIndex={1100}
			onClose={() => setOpen(false)} extra={<Button icon={<ReloadOutlined />} loading={busy}
			onClick={() => apply(envApi.list())}>刷新</Button>}>
			{open && active && editable && removal && <Modal open title={removal.managed ? "删除服务端安装目录？" : "从列表移除？"}
				okText={removal.managed ? removalFailed ? "重新检查并删除" : "确认删除" : "确认移除"}
				okButtonProps={{danger: true}} cancelText="取消" cancelButtonProps={{disabled: busy}}
				confirmLoading={busy} closable={!busy} keyboard={!busy} mask={{closable: false}}
				onOk={removeTool} onCancel={() => setRemoval(undefined)}>
				<Flex vertical gap={10} style={{overflowWrap: "anywhere"}}>
					<Text>{removal.managed ? "将永久删除以下目录及其中的所有文件，此操作无法撤销。" : "将移除以下安装记录，保留服务端文件。"}</Text>
					<Text strong>{removal.managed ? removal.directory : removal.home}</Text>
					<Text type="warning">使用此版本的启动配置将恢复自动匹配。{removal.isDefault && "默认版本也将取消。"}</Text>
					{removal.managed && busy && <Flex gap={8}><Spin size="small" />正在检查占用，确认空闲后删除…</Flex>}
				</Flex>
			</Modal>}
			<Flex vertical gap={12} style={{overflowWrap: "anywhere"}}>
				{readError && !state && <Button onClick={() => apply(envApi.list())}>重新读取</Button>}
				{!state && !readError && <Spin />}
				{state && <>
					<Flex align="center" justify="space-between" gap={8} wrap>
						<Select<ToolKind> aria-label="构建工具类型" style={{width: 160}} value={kind} onChange={setKind}
							options={(Object.keys(toolNames) as ToolKind[]).map(value => ({
								value, label: toolNames[value] + " · " + state.tools.filter(item => item.kind === value).length,
							}))} />
						<Flex align="center" gap={8} wrap>
							<Button icon={<DownloadOutlined />} type="primary" disabled={disabled}
								onClick={() => setDialog({action: "download"})}>在线下载</Button>
							{editable && <><Button icon={<PlusOutlined />} disabled={disabled}
								onClick={() => setDialog({action: "add"})}>手动添加</Button>
							<Button icon={<SearchOutlined />} disabled={disabled}
								onClick={() => apply(envApi.scan())}>快速扫描</Button>
							<Button disabled={disabled} onClick={() => setDialog({action: "scan"})}>扫描指定目录</Button></>}
						</Flex>
					</Flex>
					<Flex align="center" gap={8} wrap>
						<Tag>{state.os} · {state.arch}</Tag>
						<Text type="secondary">服务端下载目录</Text>
						<Text copyable>{kind === "jdk" ? state.jdkDir : state.mavenDir}</Text>
					</Flex>
					{job && job.status !== "error" && job.id !== dismissed && <JobStatus key={job.id} job={job} busy={busy}
						onCancel={() => apply(envApi.cancel(job.id))} />}
					{!tools.length && <Text type="secondary">尚未添加 {toolNames[kind]}。{editable ? "可快速扫描服务端已有安装，或在线下载。" : "可在线下载。" }</Text>}
					{tools.map(tool => <Flex key={tool.id} vertical gap={6}>
						<Divider style={{marginBlock: 4}} />
						<Flex align="center" gap={8} wrap>
							<Text strong>{toolNames[kind]} {tool.version || "未知版本"}</Text>
							{tool.isDefault && <Tag color="blue">默认</Tag>}
							<Tag>{tool.source}</Tag>
							<Text type="secondary">{[tool.vendor, tool.arch].filter(Boolean).join(" · ")}</Text>
						</Flex>
						<Flex align="center" gap={8} wrap>
							<Text style={{flex: "1 1 280px"}} copyable>{tool.home}</Text>
							{editable && <Flex align="center" gap={4} wrap>
								{localRoot && <Button size="small" type="text" icon={<FolderOpenOutlined />} disabled={disabled}
									onClick={() => apply(envApi.reveal(tool.id))}>打开目录</Button>}
								<Button size="small" type="link" disabled={disabled || (!!tool.issue && !tool.isDefault)}
									onClick={() => apply(envApi.setDefault(tool.id))}>{tool.isDefault ? "取消默认" : "设为默认"}</Button>
								<Button size="small" type="text" danger disabled={disabled || (tool.managed && !tool.directory)}
									onClick={() => {setRemovalFailed(false); setRemoval(tool);}}>{tool.managed ? "删除" : "从列表移除"}</Button>
							</Flex>}
						</Flex>
						{tool.issue && <Text type="danger">{tool.issue}{tool.managed && (editable ? " 请先删除该安装，再手动下载。" : " 请联系管理员处理。")}</Text>}
					</Flex>)}
					{active && open && dialog && (editable || dialog.action === "download") && <EnvironmentDialog
						key={kind} canBrowse={access === "root"} kind={kind} state={state} dialog={dialog} previous={downloads[kind]}
						onClose={() => setDialog(undefined)} onChange={(next, choice) => {
							if (choice) setDownloads(current => ({...current, [kind]: {...choice, id: next.job?.id}}));
							setDismissed(job?.id);
							setState(next);
						}} />}
				</>}
			</Flex>
		</Drawer>
	</EnvironmentContext.Provider>;
}
