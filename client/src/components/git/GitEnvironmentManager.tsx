import {useEffect, useRef, useState} from "react";
import {Alert, App, Button, Divider, Drawer, Flex, Input, Modal, Select, Spin, Tag, Typography} from "antd";
import {DownloadOutlined, PlusOutlined, ReloadOutlined} from "@ant-design/icons";
import {gitEnvApi, type GitEnvironment, type GitRequest, type GitTool} from "../../http/gitEnvironment";
import {gitCapabilities, unsupportedActions} from "./gitCapabilities";
import {isLocalRunnerService} from "../../http/serviceContext";
import {useKeepAliveActive} from "../../layout/keepAliveActive";

const {Text} = Typography;
const sourceNames = {manual: "手动添加", system: "系统", download: "在线下载"};
type Dialog = "download" | "add" | GitTool;
type Download = {source: string; versions?: string[]; version?: string; error?: string};

export function gitDownloadSources(sources: GitEnvironment["downloadSources"]) {
	// 旧服务未提供下载源列表，显式空列表则表示平台不支持下载。
	return sources ?? [{id: "github", label: "GitHub Desktop · dugite-native"}];
}

export function useGitEnvironment() {
	const active = useKeepAliveActive();
	const [state, setState] = useState<GitEnvironment>();
	const revision = useRef(0);
	const [error, setError] = useState("");
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (!active) {
			setOpen(false);
			return;
		}
		const current = ++revision.current;
		void gitEnvApi.run({action: "list"}).then(result => {
			if (revision.current !== current) return;
			if (result.success && Array.isArray(result.result?.tools)) {
				setState(result.result);
				setError("");
			} else setError(result.message || "读取 Git 环境失败");
		});
		return () => {revision.current++;};
	}, [active]);
	const tool = state?.tools.find(item => item.id === state.active);
	function update(next: GitEnvironment) {
		// A slower list request from page activation must not replace a fresh selection.
		revision.current++;
		setState(next);
		setError("");
	}
	return {state, tool, error, open: active && open, setOpen, update, setError};
}

export default function GitEnvironmentManager({environment, onChange}: {
	environment: ReturnType<typeof useGitEnvironment>;
	onChange: () => void;
}) {
	const {state, error, open, setOpen, update, setError} = environment;
	const {message} = App.useApp();
	const [busy, setBusy] = useState<GitRequest["action"]>();
	const [dialog, setDialog] = useState<Dialog>();
	const [path, setPath] = useState("");
	const [download, setDownload] = useState<Download>();
	const sources = gitDownloadSources(state?.downloadSources);
	const [dialogError, setDialogError] = useState("");
	const canManage = state?.canManage && isLocalRunnerService();
	useEffect(() => {if (!open) show();}, [open]);

	async function loadVersions(source: string) {
		const pending = {source};
		setDownload(pending);
		setDialogError("");
		const result = await gitEnvApi.versions(state?.downloadSources ? source : undefined);
		const versions = result.success && Array.isArray(result.result) ? result.result : [];
		const error = result.success ? versions.length ? undefined : "当前下载源暂无可用版本" : result.message || "获取 Git 版本失败";
		// 即使快速切回同一来源，也只接受本次请求的响应。
		setDownload(current => current === pending ? {source, versions, version: versions[0], error} : current);
	}

	function show(next?: Dialog) {
		setDialogError("");
		setPath("");
		setDialog(next);
		if (next === "download" && sources.length) void loadVersions(sources[0].id);
		else setDownload(undefined);
	}

	async function apply(request: GitRequest) {
		if (busy || (!canManage && request.action !== "refresh")) return;
		setBusy(request.action);
		setDialogError("");
		setError("");
		const result = await gitEnvApi.run(request);
		setBusy(undefined);
		if (!result.success || !Array.isArray(result.result?.tools)) {
			const report = dialog ? setDialogError : setError;
			report(result.message || "操作失败，请重新检测");
			return;
		}
		update(result.result);
		if (request.action === "download") message.success("Git 安装完成，可在列表中选择使用");
		show();
		onChange();
	}

	const removal = typeof dialog === "object" ? dialog : undefined;
	const managed = removal?.source === "download" && !removal.orphaned;
	const title = dialog === "add" ? "手动添加 Git" : dialog === "download" ? "在线下载 Git"
		: managed ? "删除下载的 Git？" : "移除 Git 记录？";
	const submit = () => {
		if (removal) return apply({action: managed ? "delete" : "remove", id: removal.id});
		if (dialog === "download" && download?.version) return apply({
			action: "download", version: download.version, ...(state?.downloadSources && {source: download.source}),
		});
		if (dialog === "add" && path.trim()) return apply({action: "add", path: path.trim()});
	};

	return <Drawer title="Git 环境管理" open={open} size="min(740px, 95vw)" onClose={() => {show(); setOpen(false);}}
		closable={!busy} keyboard={!busy} mask={{closable: !busy}}
		extra={<Button icon={<ReloadOutlined/>} disabled={!!busy} loading={busy === "refresh"}
			onClick={() => apply({action: "refresh"})}>重新检测</Button>}>
		<Flex vertical gap={12} style={{overflowWrap: "anywhere"}}>
			{error && <Alert type="error" showIcon title={error}/>}
			{!state && !error && <Spin/>}
			{state && <>
				<Flex align="center" gap={8} wrap>
					<Tag>{state.os} · {state.arch}</Tag>
					<Text strong>{state.selected ? "指定版本" : "自动选择"}</Text>
					{canManage && <>
						<Button size="small" disabled={!state.selected || !!busy} onClick={() => apply({action: "select", id: ""})}>恢复自动选择</Button>
						<Button disabled={!!busy} icon={<PlusOutlined/>} onClick={() => show("add")}>手动添加</Button>
						<Button disabled={!!busy} icon={<DownloadOutlined/>} type="primary" onClick={() => show("download")}>在线下载</Button>
					</>}
				</Flex>
				{canManage ? <>
					<Text type="secondary">选择会影响连接此服务的所有用户。安装 Git 不会更改已指定的版本。</Text>
					<Text>下载目录　<Text copyable>{state.directory}</Text></Text>
				</> : <Text type="secondary">仅服务所在电脑上的 root 可以添加、下载、选择和移除 Git。</Text>}
				{!state.active && <Alert showIcon type="warning" title={state.selected ? "指定的 Git 不可用" : "服务端没有可用的 Git"}
					description={canManage ? state.selected ? "请选择其他版本或恢复自动选择。" : "请添加已安装的 Git、在线下载或重新检测。"
						: "请联系本机 root 配置 Git，然后重新检测。"}/>}
				{state.tools.map(tool => {
					const unsupported = unsupportedActions(tool);
					return <Flex key={tool.id} vertical gap={6}>
						<Divider style={{marginBlock: 4}}/>
						<Flex gap={8} align="center" wrap>
							<Text strong>Git {tool.version || "未知版本"}</Text>
							<Tag>{sourceNames[tool.source]}</Tag>
							{state.active === tool.id && <Tag color="green">使用中</Tag>}
							{state.selected === tool.id && <Tag color="blue">已指定</Tag>}
						</Flex>
						<Flex gap={8} align="center" wrap>
							<Text style={{flex: "1 1 250px"}} copyable={!!tool.path}>{tool.path}</Text>
							{canManage && <>
								<Button size="small" disabled={!!busy || state.selected === tool.id || !gitCapabilities(tool).basic}
									onClick={() => apply({action: "select", id: tool.id})}>使用此版本</Button>
								{tool.source !== "system" && <Button size="small" danger type="text" disabled={!!busy || state.selected === tool.id}
									title={state.selected === tool.id ? "请先切换到其他 Git 或恢复自动选择" : undefined}
									onClick={() => show(tool)}>{tool.source === "download" && !tool.orphaned ? "删除" : "移除"}</Button>}
							</>}
						</Flex>
						{tool.issue && <Text type="danger">{tool.issue}</Text>}
						{unsupported && <Text type="warning">不支持{unsupported}</Text>}
					</Flex>;
				})}
			</>}
		</Flex>
		{open && canManage && dialog && <Modal open title={title} confirmLoading={!!busy} onCancel={() => show()} onOk={submit}
			width={dialog === "download" ? 650 : undefined}
			cancelText="取消" cancelButtonProps={{disabled: !!busy}} closable={!busy} keyboard={!busy} mask={{closable: false}}
			okText={removal ? managed ? "确认删除" : "确认移除" : dialog === "download" ? "下载并安装" : "添加并使用"}
			okButtonProps={{danger: !!removal, disabled: dialog === "download" ? !download?.version : dialog === "add" && !path.trim()}}>
			<Flex vertical gap={10} style={{marginTop: 16, overflowWrap: "anywhere"}}>
				{dialog === "add" && <>
					<Text>填写服务端可信 Git 可执行文件的绝对路径，添加时会执行该文件检测版本，并将其指定为服务端 Git。</Text>
					<Input aria-label="Git 可执行文件" value={path} disabled={!!busy} onChange={e => setPath(e.target.value)}
						placeholder={state.os === "windows" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git"}/>
				</>}
				{dialog === "download" && <>
					<Flex gap={12} wrap>
						<Flex vertical gap={6} style={{flex: "2 1 285px", minWidth: 0}}>
							<Text strong>下载源</Text>
							<Select aria-label="Git 下载源" value={download?.source} placeholder="暂无可用下载源"
								disabled={!!busy || !sources.length} onChange={loadVersions}
								options={sources.map(({id, label}) => ({value: id, label}))}/>
						</Flex>
						<Flex vertical gap={6} style={{flex: "1 1 180px", minWidth: 0}}>
							<Text strong>发行版本</Text>
							<Select aria-label="Git 发行版本" value={download?.version} disabled={!!busy || !download?.versions?.length}
								loading={!!download && !download.versions} placeholder={download && !download.versions ? "正在加载" : "暂无可用版本"}
								options={download?.versions?.map(value => ({value}))}
								onChange={version => {setDownload(current => current && {...current, version}); setDialogError("");}}/>
						</Flex>
					</Flex>
					{!sources.length && <Alert type="warning" showIcon title="当前服务端平台暂无可用下载源"/>}
					{download?.error && <Alert type="error" showIcon title={download.error}
						action={<Button size="small" onClick={() => loadVersions(download.source)}>重试</Button>}/>}
					<Text>服务端平台　{state.os} · {state.arch}</Text>
					<Text>下载目录　{state.directory}</Text>
					{busy && <Text role="status">正在下载并安装 Git，请稍候…</Text>}
				</>}
				{removal && <>
					<Text>{managed ? "将永久删除这个版本的安装目录和其中的文件，无法撤销。" : "将移除这条记录，磁盘上的文件会保留。"}</Text>
					<Text strong>{removal.path}</Text>
					{state.active === removal.id && <Text type="warning">当前服务正在使用此版本，移除后可能需要重新选择 Git。</Text>}
				</>}
				{dialogError && <Alert type="error" showIcon title={dialogError}/>}
			</Flex>
		</Modal>}
	</Drawer>;
}
