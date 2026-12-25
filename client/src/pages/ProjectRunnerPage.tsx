import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {Alert, Badge, Segmented, Button, Dropdown, Empty, Flex, Modal, Popconfirm, Select, Spin, Tag, Typography, theme} from "antd";
import {BugOutlined, LoadingOutlined, BuildOutlined, CopyOutlined, CaretRightOutlined, DownOutlined, EllipsisOutlined, FileZipOutlined, DeleteOutlined, ImportOutlined, EditOutlined, InfoCircleOutlined, PlusOutlined, ReloadOutlined, StopOutlined} from "@ant-design/icons";
import "./ProjectRunnerPage.css";
import {runner, type Action, type Grant, type Project, type RunMode, type RunStatus, type Workspace} from "../http/projectRunner";
import EnvironmentManager, {EnvironmentButton} from "../components/projectRunner/EnvironmentManager";
import EnvironmentCheck from "../components/projectRunner/EnvironmentCheck";
import ImportProfile, {ProfileDetails} from "../components/projectRunner/ImportProfile";
import {forceLabel} from "./projectGrant";
import ProjectScanner from "../components/projectRunner/ProjectScanner";
import TrustedDirectories from "../components/projectRunner/TrustedDirectories";
import {cancellationLabel, compileItem, controlState, inactive, packaging, type Pending} from "../components/projectRunner/controlState";
import {copyName} from "../components/projectRunner/profileFields";
import ProfileEditor from "../components/projectRunner/ProfileEditor";
import {debug} from "../components/projectRunner/debugApi";
import DebugPanel from "../components/projectRunner/DebugPanel";
import RunLog from "../components/projectRunner/RunLog";
import {useKeepAliveActive} from "../layout/keepAliveActive";

const labels = {
	idle: "未运行", compiling: "编译中", starting: "启动中", running: "运行中",
	stopping: "停止中", stopped: "已停止", failed: "失败",
};

function Stopping({elapsed}: {elapsed: number}) {
	const [seconds, setSeconds] = useState(Math.floor(elapsed / 1000));
	useEffect(() => {
		const start = performance.now() - elapsed;
		const tick = () => setSeconds(Math.floor((performance.now() - start) / 1000));
		tick();
		const timer = window.setInterval(tick, 250);
		return () => window.clearInterval(timer);
	}, [elapsed]);
	return <Tag color="processing">优雅停止中 · {seconds}s</Tag>;
}

function Status({project}: {project: RunStatus}) {
	const {status, ready, operation, launching, restarting, stoppingMs, forcing} = project;
	const cancellation = cancellationLabel(project);
	if (cancellation) return <Tag color="processing">{cancellation}</Tag>;
	if (status === "stopping") return forcing ? <Tag color="error">强制停止中</Tag> : <Stopping elapsed={stoppingMs ?? 0} />;
	if (restarting) return <Tag color="processing">重启中</Tag>;
	if (launching) return <Tag color="processing">启动中</Tag>;
	const color = status === "running" ? "success" : status === "failed" ? "error"
		: ["idle", "stopped"].includes(status) ? "default" : "processing";
	const label = status === "running" && ready ? "已就绪" : labels[status];
	if (status === "compiling" && operation === "clean") return <Tag color={color}>清理中</Tag>;
	if (status === "compiling" && packaging(operation)) return <Tag color={color}>构建中</Tag>;
	return <Tag color={color}>{label}</Tag>;
}

function Controls({recoveryVersion, restricted, grant, project: p, refresh, edit, copy, selector, select}: {recoveryVersion: number; restricted: boolean; grant: Grant; select: (next: string) => void; copy: () => void; selector: React.ReactNode; edit: () => void; project: Project; refresh: () => Promise<void>}) {
	const [pending, setPending] = useState<Pending>({});
	const controls = controlState(p.normalRun, p.debugRun, pending);
	const {idle, busy, compile, build} = controls;
	const [details, setDetails] = useState(false);
	const [deleteRevision, setDeleteRevision] = useState<string>();
	const [error, setError] = useState("");
	const [available, setAvailable] = useState<boolean>();
	const cacheRequest = useRef(0);
	const item = compileItem(available);

	useEffect(() => setError(""), [recoveryVersion]);

	async function checkCache(open: boolean) {
		const request = ++cacheRequest.current;
		setAvailable(undefined);
		if (!open) return;
		const response = await runner.cacheAvailable(p.id);
		if (request === cacheRequest.current) setAvailable(response.success && response.result === true);
	}

	async function run(action: Action, mode: RunMode = "normal") {
		setPending(prev => ({...prev, [mode]: action}));
		setError("");
		try {
			const response = action === "start" && mode === "debug" ? await debug(p.id, "start") : await runner.run(action, p.id, mode);
			if (!response.success) setError(response.message);
			else if (action !== "stop" && action !== "forceStop" && action !== "remove") select(mode === "debug" ? "调试" : "运行日志");
			await refresh();
		} catch (err) {
			setError(err instanceof Error ? err.message : "请求失败，请刷新后重试");
		} finally {
			setPending(prev => ({...prev, [mode]: undefined}));
		}
	}

	function launchButton(mode: RunMode) {
		const {launch, running, canRestart} = controls[mode];
		const normal = mode === "normal";
		const label = normal ? "运行" : "Debug运行";
		const instance = normal ? p.normalRun : p.debugRun;
		if (instance.status === "stopping" && !instance.cancelling) {
			const forcing = !!instance.forcing || pending[mode] === "forceStop";
			return <Button danger type="primary" loading={forcing} icon={<LoadingOutlined spin />}
				onClick={() => run("forceStop", mode)}>{forceLabel(instance.restarting)}</Button>;
		}
		const type = normal && !running ? "primary" : "default";
		if (launch.loading) return <Button type={type} aria-label={label} loading>{label}</Button>;
		return <Dropdown disabled={launch.disabled} trigger={["click"]} menu={{items: running ? [
			{key: "restart", label: "重启", icon: <ReloadOutlined />, disabled: !canRestart, onClick: () => run("restart", mode)},
			{key: "stop", label: "停止", icon: <StopOutlined />, danger: true, onClick: () => run("stop", mode)},
		] : [
			{key: "start", label: "启动", icon: <CaretRightOutlined />, onClick: () => run("start", mode)},
		]}}>
			<Button aria-label={label} type={type} icon={running ? <Badge status="success" /> : normal ? <CaretRightOutlined /> : <BugOutlined />}>
				{label}<DownOutlined />
			</Button>
		</Dropdown>;
	}

	function instanceStatus(mode: RunMode) {
		const normal = mode === "normal";
		const instance = normal ? p.normalRun : p.debugRun;
		const configuredPort = normal ? p.port : p.debugPort ?? p.port;
		const port = instance.activePort !== undefined && !inactive(instance) ? instance.activePort : configuredPort;
		return <Flex gap={6} align="center" wrap>
			<Typography.Text>{normal ? "普通" : "Debug"}</Typography.Text>
			<Status project={instance} />
			{grant === "full" && controls[mode].cancel && <Button size="small" type="link" danger onClick={() => run("stop", mode)}>
				{!normal && "Debug "}{controls[mode].launch.loading ? "取消启动" : packaging(instance.operation) ? "取消构建" : instance.operation === "clean" ? "取消清理" : "取消编译"}
			</Button>}
			{port != null && <Tag>端口 {port}</Tag>}
			{instance.configChanged && <Tag color="warning">配置已修改，重启后生效</Tag>}
			{instance.activeMainClass && instance.activeMainClass !== p.mainClass &&
				<Typography.Text type="secondary">当前主类 {instance.activeMainClass}</Typography.Text>}
			{instance.pid != null && <Typography.Text type="secondary">PID {instance.pid}</Typography.Text>}
			{instance.exitCode != null && <Typography.Text type="secondary">退出码 {instance.exitCode}</Typography.Text>}
		</Flex>;
	}

	return <>
		<Flex className="runner-toolbar" gap="8px 24px" align="center" wrap>
			{selector}
			<div className="runner-toolbar-environment">
				<EnvironmentCheck key={p.id} profile={p} />
			</div>
			<Flex className="runner-toolbar-actions" align="center" gap={4}>
				{grant === "full" && <Button type="text" icon={<EditOutlined />} onClick={edit}>编辑</Button>}
				<Button type="text" icon={<InfoCircleOutlined />} onClick={() => setDetails(true)}>详情</Button>
				{grant === "full" && <Dropdown trigger={["click"]} menu={{items: [
					{key: "copy", label: "复制配置", icon: <CopyOutlined />, disabled: busy, onClick: copy},
					{type: "divider"},
					{key: "remove", label: "删除配置", icon: <DeleteOutlined />, danger: true,
						disabled: !idle || busy, onClick: () => setDeleteRevision(p.revision)},
				]}}>
					<Button type="text" aria-label="更多配置操作" title="更多配置操作" icon={<EllipsisOutlined />} />
				</Dropdown>}
			</Flex>
		</Flex>
		{grant === "full" && <Modal open={!!deleteRevision && deleteRevision === p.revision}
			title={"删除启动配置「" + p.name + "」？"} okText="删除" cancelText="取消"
			okButtonProps={{danger: true, disabled: !idle || busy}} onCancel={() => setDeleteRevision(undefined)}
			onOk={() => {setDeleteRevision(undefined); void run("remove");}}>
			将删除 .super-toolbox 中对应的运行配置和本机变量，不影响源码及 IDEA 文件。
		</Modal>}
		<Flex align="center" wrap gap={8}>
			{instanceStatus("normal")}
			{instanceStatus("debug")}
			<Typography.Text type="secondary" style={{overflowWrap: "anywhere"}}>{p.root} · {p.mainClass}</Typography.Text>
		</Flex>
		<Flex gap={8} align="center" wrap>
			{grant === "full" && <><Dropdown key={p.revision} onOpenChange={checkCache} disabled={compile.disabled} trigger={compile.loading ? [] : ["click"]} menu={{items: [
				{key: "clean", label: "清除编译缓存", onClick: () => run("clean")},
				{...item, onClick: () => run(item.key)},
			]}}>
				<Button loading={compile.loading} icon={<BuildOutlined />}>编译<DownOutlined /></Button>
			</Dropdown>
			<Dropdown disabled={build.disabled} trigger={build.loading ? [] : ["click"]} menu={{items: [
				{key: "package", label: "打包（跳过测试）", onClick: () => run("package")},
				{key: "packageTest", label: "打包并运行测试", onClick: () => run("packageTest")},
			]}}>
				<Button loading={build.loading} icon={<FileZipOutlined />}>构建<DownOutlined /></Button>
			</Dropdown>
			{launchButton("normal")}</>}
			{grant === "full" && launchButton("debug")}
		</Flex>
		{[p.normalRun, p.debugRun].map((r, i) => r.logError && <Alert key={i} type="warning" title={(i ? "Debug" : "普通") + "日志 · " + r.logError} />)}
		{!!p.normalRun.artifacts?.length && <Flex vertical gap={4} style={{maxHeight: 100, overflow: "auto"}}>
			{p.normalRun.artifacts.map(path => <Typography.Text key={path} copyable={{text: path}} style={{overflowWrap: "anywhere"}}>
				构建产物 · {path}
			</Typography.Text>)}
		</Flex>}
		{!!p.missingBuild?.length && <Alert type="warning" title={"请编辑配置补齐本机编译变量 " + p.missingBuild.join("、")} />}
		{!!p.missingRun?.length && <Alert type="warning" title={"请编辑配置补齐本机启动变量 " + p.missingRun.join("、")} />}
		{!!p.missing.length && <Alert type="warning" title={"缺少必填编译变量 " + p.missing.join("、")} />}
		{error && <Alert showIcon type="error" title={error} closable onClose={() => setError("")} />}
		<Modal open={details} title={p.name} footer={null} width={640} onCancel={() => setDetails(false)}>
			{details && <ProfileDetails key={JSON.stringify([p.id, p.revision, restricted])} profile={p} readOnly={restricted} />}
		</Modal>
	</>;
}

function ProjectConsole({recoveryVersion, grant, restricted, project, selector, edit, copy, update, refresh}: {
	recoveryVersion: number; grant: Grant; restricted: boolean;
	project: Project;
	selector: React.ReactNode;
	edit: () => void;
	copy: () => void;
	update: (p: Project, previous: Project) => void;
	refresh: () => Promise<void>;
}) {
	const [tab, setTab] = useState(project.debugRun.debug && inactive(project.normalRun) ? "调试" : "运行日志");
	const [opened, setOpened] = useState(tab === "调试");
	function select(next: string) {
		setTab(next);
		if (next === "调试") setOpened(true);
	}
	return <>
		<Flex vertical gap={12} style={{flexShrink: 0, maxHeight: "45%", overflowY: "auto"}}>
			<Controls restricted={restricted} recoveryVersion={recoveryVersion} grant={grant} selector={selector} project={project} edit={edit} copy={copy} refresh={refresh} select={select} />
		</Flex>
		<Segmented value={tab} options={["运行日志", "Debug 日志", "调试"]} onChange={select} style={{alignSelf: "start"}} />
		<RunLog restricted={restricted} project={project} tab={tab} onUpdate={update} />
		{opened && <Flex vertical gap={10} style={{display: tab === "调试" ? "flex" : "none", flex: 1, minHeight: 0}}>
			<DebugPanel module={project.module} visible={tab === "调试"} readOnly={grant !== "full"} id={project.id} live={project.debugRun.debug} />
		</Flex>}
	</>;
}

export default function ProjectRunnerPage() {
	const {token} = theme.useToken();
	const active = useKeepAliveActive();
	const [workspace, setWorkspace] = useState<Workspace>();
	const [selectedRoot, setSelectedRoot] = useState("");
	const [selections, setSelections] = useState<Record<string, string>>({});
	const [error, setError] = useState("");
	const [recovering, setRecovering] = useState<{root: string; action: "rescan" | "restore"}>();
	const [recoveryError, setRecoveryError] = useState("");
	const [recoveryVersions, setRecoveryVersions] = useState<Record<string, number>>({});
	const [editor, setEditor] = useState<{project?: Project; copyAs?: string}>();
	const [adding, setAdding] = useState<string>();
	const [dialog, setDialog] = useState<"scan" | "manage">();
	const [removeError, setRemoveError] = useState("");
	const latestRefresh = useRef<Promise<void> | null>(null);
	const groups = useMemo(() => {
		const byRoot = new Map(workspace?.roots.map(root => [root, [] as Project[]]));
		for (const project of workspace?.projects ?? []) byRoot.get(project.root)?.push(project);
		return byRoot;
	}, [workspace]);
	const root = groups.has(selectedRoot) ? selectedRoot : workspace?.roots[0];
	const access = workspace ? workspace.grant ?? "root" : "query";
	const restricted = access !== "root";
	const issues = restricted ? [] : workspace?.issues ?? [];
	const grant = access === "root" ? "full" : access;
	const profiles = root ? groups.get(root) ?? [] : [];
	const current = profiles.find(p => p.id === selections[p.root]) ?? profiles[0];

	function selectProfile(path: string, id: string) {
		setSelections(previous => ({...previous, [path]: id}));
	}

	const refresh = useCallback((reload = false) => {
		const request: Promise<void> = runner.list(reload).then(response => {
			// Concurrent actions must both stay pending until the latest list arrives.
			if (request !== latestRefresh.current) return latestRefresh.current ?? undefined;
			setError(response.success ? "" : response.message);
			if (response.success) setWorkspace(response.result);
			else setWorkspace(undefined);
		});
		latestRefresh.current = request;
		return request;
	}, []);

	useEffect(() => {
		if (!active) return;
		let cancelled = false;
		let timer: number;
		async function poll(initial = false) {
			await refresh(initial);
			if (!cancelled) timer = window.setTimeout(poll, 5000);
		}
		void poll(true);
		return () => {cancelled = true; window.clearTimeout(timer);};
	}, [active, refresh]);

	useEffect(() => {
		if (!active || !workspace) setDialog(undefined);
		if (!active || grant !== "full") {
			setEditor(undefined);
			setAdding(undefined);
		}
	}, [active, grant, !!workspace]);

	const update = useCallback((project: Project, previous: Project) => {
		// A list refresh or save can replace the project while a log request is in flight.
		setWorkspace(prev => prev && {...prev, projects: prev.projects.map(p =>
			p === previous && p.revision === project.revision && p.logRevision === project.logRevision ? project : p
		)});
	}, []);

	async function recover(path: string, action: "rescan" | "restore") {
		if (restricted || recovering) return;
		setRecovering({root: path, action});
		setRecoveryError("");
		try {
			const response = await runner[action](path);
			if (!response.success) {
				setRecoveryError(path + " · " + response.message);
				return;
			}
			setRecoveryVersions(prev => ({...prev, [path]: (prev[path] ?? 0) + 1}));
			await refresh();
		} catch (err) {
			setRecoveryError(path + " · " + (err instanceof Error ? err.message : "请求失败，请重试"));
		} finally {
			setRecovering(undefined);
		}
	}

	async function removeProject(path: string) {
		setRemoveError("");
		const response = await runner.removeProject(path);
		if (!response.success) return setRemoveError(response.message);
		await refresh();
	}

	function saved(project: Project) {
		setAdding(undefined);
		setEditor(undefined);
		setSelectedRoot(project.root);
		selectProfile(project.root, project.id);
		setWorkspace(prev => prev && {...prev, projects: prev.projects.map(p => p.id === project.id ? project : p)});
		void refresh();
	}

	if (workspace?.projects.some(p => !p.normalRun || !p.debugRun)) {
		return <Alert type="warning" showIcon title="当前服务端不支持独立的普通与 Debug 实例，请升级服务端后刷新。"
			action={<Button onClick={() => refresh(true)}>刷新</Button>} />;
	}

	const selector = <Flex align="center" gap={8} style={{width: grant === "full" ? 384 : 320, maxWidth: "100%"}}>
		<Select aria-label="启动方案" placeholder="暂无启动方案" disabled={!current}
		style={{flex: 1, minWidth: 0}} value={current?.id}
		options={profiles.map(p => ({value: p.id, label: p.name, project: p}))}
		optionRender={({data}) => <Flex justify="space-between" gap={8}>
			<Typography.Text ellipsis>{data.label}</Typography.Text>
			<Status project={data.project} />
		</Flex>}
		onChange={id => root && selectProfile(root, id)} />
		{grant === "full" && <Dropdown trigger={["click"]} menu={{items: [
			{key: "new", label: "新建启动配置", icon: <PlusOutlined />, onClick: () => setEditor({})},
			{key: "import", label: "导入 IDEA 配置", icon: <ImportOutlined />, onClick: () => setAdding(root)},
		]}}>
			<Button type="primary" title="新建或导入启动配置" aria-label="新建或导入启动配置" style={{paddingInline: 10}}>
				<PlusOutlined /><DownOutlined style={{fontSize: 10}} />
			</Button>
		</Dropdown>}
	</Flex>;
	const addButton = <Button type="text" aria-label="添加项目" title="添加项目" icon={<PlusOutlined />}
		onClick={restricted ? () => setDialog("scan") : undefined} />;
	const surface = {padding: 16, borderRadius: token.borderRadiusLG, background: token.colorBgContainer};
	return <Flex vertical gap={12} style={{height: "100%", padding: 16, minWidth: 680, color: token.colorText}}>
		{error && <Alert type="error" title={error} action={<Button onClick={() => refresh(true)}>刷新</Button>} />}
		{removeError && <Alert type="error" showIcon title={removeError} closable onClose={() => setRemoveError("")} />}
		{!restricted && recoveryError && <Alert type="error" showIcon title={recoveryError} closable onClose={() => setRecoveryError("")} />}
		{(issues.length > 0 || !!workspace?.warnings?.length) && <Alert type="warning" showIcon title="项目配置提示"
			description={<Flex vertical gap={8} style={{maxHeight: 140, overflow: "auto", overflowWrap: "anywhere"}}>
				{issues.length ? issues.map(issue => <Flex key={issue.root} gap={8} align="center" wrap>
					<div style={{flex: "1 1 300px"}}><strong>{issue.root}</strong><div>{issue.message}</div></div>
					<Button size="small" disabled={!!recovering} loading={recovering?.root === issue.root && recovering.action === "rescan"}
						onClick={() => recover(issue.root, "rescan")}>重新扫描</Button>
					{issue.canRestore && <Popconfirm title="恢复之前的配置？" okText="恢复" cancelText="取消" disabled={!!recovering}
						description={<div style={{maxWidth: 320, overflowWrap: "anywhere"}}>将之前的配置快照写入 {issue.root} 的当前分支。恢复后不会自动启动项目。</div>}
						onConfirm={() => recover(issue.root, "restore")}>
						<Button size="small" disabled={!!recovering} loading={recovering?.root === issue.root && recovering.action === "restore"}>恢复之前的配置</Button>
					</Popconfirm>}
				</Flex>) : workspace?.warnings.map((line, i) => <div key={i}>{line}</div>)}
			</Flex>} />}
		{!workspace && !error && <Spin />}
		{workspace && <EnvironmentManager key={access} access={access}><Flex gap={12} style={{flex: 1, minHeight: 0}}>
			<Flex vertical gap={12} style={{...surface, width: 234, flexShrink: 0}}>
				<Flex justify="space-between" align="center">
					<Typography.Text strong>项目 · {groups.size}</Typography.Text>
					<Flex><Button type="text" aria-label="刷新项目" title={!restricted && root ? "重新扫描当前项目" : "刷新项目"} icon={<ReloadOutlined />}
						disabled={!!recovering} loading={recovering?.action === "rescan" && recovering.root === root}
						onClick={() => !restricted && root ? recover(root, "rescan") : refresh(true)} />
					{restricted ? addButton : <Dropdown trigger={["click"]} menu={{items: [
						{key: "scan", label: "扫描项目", onClick: () => setDialog("scan")},
						{key: "manage", label: "管理信任目录", onClick: () => setDialog("manage")},
					]}}>{addButton}</Dropdown>}
					<EnvironmentButton /></Flex>
				</Flex>
				<div style={{flex: 1, overflowY: "auto"}}>
					{Array.from(groups, ([path, configs]) => {
						const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
						const running = configs.flatMap(p => [p.normalRun, p.debugRun]).filter(p => !inactive(p)).length;
						return <Flex key={path} align="center" style={{marginBottom: 4, borderRadius: token.borderRadius,
							background: root === path ? token.colorPrimaryBg : undefined}}>
							<Button type="text" aria-label={"项目 " + path}
								aria-pressed={root === path} onClick={() => setSelectedRoot(path)}
								style={{height: "auto", display: "block", textAlign: "left", padding: 8, minWidth: 0, flex: 1}}>
								<Flex align="center" gap={4} justify="space-between">
									<Typography.Text strong ellipsis>{name}</Typography.Text>
									<Tag>{configs.length} 个方案</Tag>
								</Flex>
								<Typography.Text type="secondary" ellipsis={{tooltip: path}} style={{display: "block"}}>{path}</Typography.Text>
								{!!running && <Tag color="processing">{running} 个实例活动中</Tag>}
							</Button>
							<Popconfirm title="移出项目？" description={<div style={{maxWidth: 280, overflowWrap: "anywhere"}}>
								仅从当前账号的项目栏移出 {path}，保留项目文件和启动配置。
							</div>} okText="移出" cancelText="取消" onConfirm={() => removeProject(path)}>
								<Button type="text" size="small" aria-label={"移出项目 " + path} title="移出项目" icon={<DeleteOutlined />} />
							</Popconfirm>
						</Flex>;
					})}
				</div>
				<Typography.Text type="secondary">配置保存在项目的 .super-toolbox 目录。外部修改后请点击刷新。</Typography.Text>
			</Flex>
			<Flex className="project-console" vertical gap={12} style={{...surface, flex: 1, minWidth: 0, overflowY: "auto"}}>
				{current ? <>
					<ProjectConsole recoveryVersion={recoveryVersions[current.root] ?? 0} restricted={restricted} grant={grant} selector={selector} key={`controls-${grant}-${current.id}-${current.logRevision ?? current.revision}`} project={current} update={update} edit={() => setEditor({project: current})}
						copy={() => setEditor({project: current, copyAs: copyName(current.name, profiles.map(p => p.name))})} refresh={refresh} />
				</> : root ? <>
					{selector}
					<Typography.Text type="secondary" style={{overflowWrap: "anywhere"}}>{root}</Typography.Text>
					<Empty style={{margin: "auto"}} description={grant === "full" ? "当前项目暂无启动方案，请新建启动配置。" : "暂无启动方案，请联系管理员。"} />
				</> : <Empty style={{margin: "auto"}} description="请点击项目栏的 + 扫描并添加项目。" />}
			</Flex>
			{active && dialog === "scan" && <ProjectScanner roots={workspace.roots} canManage={!restricted}
				onCancel={() => setDialog(undefined)} onAdd={path => {
					setDialog(undefined);
					setSelectedRoot(path);
					void refresh();
				}} />}
			{active && !restricted && dialog === "manage" && <TrustedDirectories
				onCancel={() => setDialog(undefined)} onChange={() => void refresh()} />}
			{active && grant === "full" &&  adding && <ImportProfile initialRoot={adding} workspace={workspace} onCancel={() => setAdding(undefined)} onImport={saved} />}
			{active && grant === "full" &&  editor && <ProfileEditor initialRoot={root} workspace={workspace} project={editor.project} copyAs={editor.copyAs} onCancel={() => setEditor(undefined)} onSave={saved} />}
		</Flex></EnvironmentManager>}
	</Flex>;
}
