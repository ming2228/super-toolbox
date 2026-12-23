import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import {Alert, Button, Checkbox, Flex, Input, Modal, Popconfirm, Popover, Radio, Select, Tabs, Tag, Typography, theme} from "antd";
import {AimOutlined, FolderOpenOutlined, ReloadOutlined, SearchOutlined, SettingOutlined} from "@ant-design/icons";
import {useKeepAliveActive} from "../../layout/keepAliveActive";
import {debug, type Breakpoint, type DebugState, type Frame, type Source, type Variable} from "./debugApi";
import DebugSource from "./DebugSource";
import SourceBrowser from "./SourceBrowser";
import {FileFind, sourceKey, type OpenSource} from "./SourceNavigation";
import {Variables, Watches} from "./DebugVariables";
import {SourceDownloads} from "./sourceDownloads";

function EditBreakpoint({initial, close, save, error}: {error: string; initial: Breakpoint; close: () => void; save: (point: Breakpoint) => Promise<boolean>}) {
	const [point, change] = useState(initial);
	const [pending, setPending] = useState(false);
	return <Modal title="编辑断点" open onCancel={close} confirmLoading={pending} onOk={async () => {
		setPending(true);
		if (await save({...point, message: point.kind === "log" ? point.message : undefined})) close();
		setPending(false);
	}}>
		<Flex vertical gap={12}>
			{error && <Alert type="error" title={error} />}
			<Typography.Text>{point.class} · 第 {point.line} 行</Typography.Text>
			<Radio.Group value={point.kind} onChange={e => change({...point, kind: e.target.value})}
				options={[{label: "暂停", value: "pause"}, {label: "日志", value: "log"}, {label: "快照", value: "snapshot"}]} />
			<Input placeholder="条件（可选），如 count > 3" value={point.condition} onChange={e => change({...point, condition: e.target.value})} />
			{point.kind === "log" && <Input placeholder={'日志模板，如订单 ${order.id}'} value={point.message} onChange={e => change({...point, message: e.target.value})} />}
		</Flex>
	</Modal>;
}

type Location = {class: string; line: number; frame?: Frame} | {path: string; line: number; module?: string};
type Dependency = {class: string; coordinate: string; location: Location};
const labels = {idle: "未调试", running: "调试中", paused: "已暂停", starting: "连接中", failed: "调试失败"};

export default function DebugPanel({id, live, readOnly, visible, module}: {module: string; visible: boolean; id: string; live: boolean; readOnly: boolean}) {
	const active = useKeepAliveActive();
	const {token} = theme.useToken();
	const [session, setSession] = useState<DebugState>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [connection, setConnection] = useState("");
	const [editing, setEditing] = useState<Breakpoint>();
	const [tab, setTab] = useState("inspect");
	const [drawer, showTree] = useState<"files" | "code" | "tree">();
	const [files, setFiles] = useState<OpenSource[]>([]);
	const [find, setFind] = useState(false);
	const [prefs, setPrefs] = useState({skipJdk: true, skipDependencies: true, follow: true, center: true, locate: true,
		autoDownload: false, locateDownloaded: true});
	const returnToPause = useRef(false);
	const follow = useRef(true);
	follow.current = prefs.follow;
	const [source, setSource] = useState<Source>();
	// External source archives do not change during one debug session.
	const archives = useRef(new Map<string, Source>());
	const [reload, setReload] = useState<{target?: Dependency; navigation?: number}>({});
	useEffect(() => {
		if (reload.target) archives.current.delete(reload.target.class);
		else archives.current.clear();
	}, [reload]);
	useEffect(() => {archives.current.clear();}, [live, id]);
	const [location, setLocation] = useState<Location>();
	const [match, setMatch] = useState<{line: number}>();
	const [sourceError, setSourceError] = useState("");
	const [dependency, setDependency] = useState<Dependency>();
	const [downloads] = useState(() => new SourceDownloads());
	const [download, setDownload] = useState<{target: Dependency; pending: boolean; error?: string}>();
	const [threads, setThreads] = useState<{id: string; name: string}[]>([]);
	const [thread, setThread] = useState("");
	const [frames, setFrames] = useState<Frame[]>([]);
	const [frame, setFrame] = useState<Frame>();
	const [variables, setVariables] = useState<Variable[]>([]);
	const [expressions, change] = useState<string[]>([]);
	const ticket = useRef(0);
	const refresh = useCallback(async () => {
		const request = ++ticket.current;
		const response = await debug(id, "state");
		if (request !== ticket.current) return;
		setConnection(response.success ? "" : response.message);
		if (response.success) setSession(response.result);
	}, [id]);
	const paused = session?.status === "paused";
	const running = session?.status === "running";
	const stop = paused ? session.pauseId : undefined;
	useEffect(() => {
		if (!active) return;
		let cancelled = false;
		let timer: number;
		async function poll() {
			await refresh();
			if (!cancelled) timer = window.setTimeout(poll, live ? 700 : 4000);
		}
		void poll();
		return () => {cancelled = true; window.clearTimeout(timer);};
	}, [live, active, refresh]);

	useEffect(() => {
		let stale = false;
		setFrames([]);
		setThread("");
		setThreads([]);
		setFrame(undefined);
		setVariables([]);
		if (stop === undefined) return;
		setTab("inspect");
		void debug(id, "threads").then(response => {
			if (stale) return;
			if (!response.success) return setError(response.message);
			setThreads(response.result);
			setThread(session?.thread || response.result[0]?.id || "");
		});
		return () => {stale = true;};
	}, [id, stop, session?.thread]);

	function selectFrame(next?: Frame, automatic = false) {
		setFrame(next);
		setVariables([]);
		if (next && (!automatic || follow.current)) {
			setLocation({class: next.class, line: next.line, frame: next});
			showTree(undefined);
		}
	}

	useEffect(() => {
		if (!thread || !paused) return;
		let stale = false;
		void debug(id, "frames", {thread}).then(response => {
			if (stale) return;
			if (!response.success) return setError(response.message);
			setFrames(response.result);
			selectFrame(response.result[0], !returnToPause.current);
			returnToPause.current = false;
		});
		return () => {stale = true;};
	}, [id, thread, paused]);

	useEffect(() => {
		if (!frame || !paused) return;
		let stale = false;
		void debug(id, "variables", {thread, frame: frame.id}).then(response => {
			if (stale) return;
			if (!response.success) return setError(response.message);
			setVariables(response.result);
		});
		return () => {stale = true;};
	}, [id, thread, frame, paused]);

	// A completed Maven request and its subsequent read can outlive the selected frame.
	const navigation = useRef(0);
	useLayoutEffect(() => () => {navigation.current++;}, [id, stop, frame, thread, location, active, visible, busy, readOnly, live]);
	const locateDownloaded = useRef(prefs.locateDownloaded);
	locateDownloaded.current = prefs.locateDownloaded;
	useEffect(() => {
		setMatch(undefined);
		const afterDownload = reload.target && reload.target.location === location;
		if (!afterDownload) {
			setDependency(undefined);
			setDownload(undefined);
			setSourceError("");
		}
		if (!location) {setSource(undefined); setSourceError(""); return;}
		let stale = false;
		setSource(prev => prev && ("class" in location ? location.class.split("$")[0] === prev.class : location.path === prev.path && location.module === prev.module) ? prev : undefined);
		const previous = "class" in location ? archives.current.get(location.class) : undefined;
		const request: Promise<AppClient.Result<Source>> = previous
			? Promise.resolve({success: true, result: previous, message: "", code: 200})
			: debug(id, "source", "class" in location ? {class: location.class} : {path: location.path, module: location.module});
		void request.then(response => {
			if (stale) return;
			if (afterDownload) {
				if (navigation.current !== reload.navigation || !locateDownloaded.current) return;
				setDependency(undefined);
				setDownload(undefined);
			}
			setSource(response.success ? response.result : undefined);
			if (response.success) {
				if ("class" in location && response.result.origin !== "project") {
					const cache = archives.current;
					if (cache.size >= 12) cache.delete(cache.keys().next().value!);
					cache.set(location.class, response.result);
				}
				const {text: _, ...entry} = response.result;
				const next = {...entry, line: location.line};
				setFiles(prev => {
					const key = sourceKey(next);
					return prev.some(f => sourceKey(f) === key)
						? prev.map(f => sourceKey(f) === key ? next : f)
						: [...prev, next];
				});
			}
			setSourceError(response.success ? "" : response.message);
			if (!response.success && "class" in location) {
				void debug(id, "sourceDependency", {class: location.class}).then(info => {
					if (stale) return;
					if (!info.success) return setSourceError(info.message);
					if (info.result) {
						setDependency({class: location.class, coordinate: info.result.coordinate, location});
					}
				});
			}
		});
		return () => {stale = true;};
	}, [id, location, reload]);

	const target = dependency?.location === location ? dependency : undefined;
	const downloadSource = useCallback((automatic: boolean) => {
		if (!target || readOnly) return;
		const request = downloads.request(target.coordinate, automatic, () => debug(id, "downloadSource", {class: target.class}));
		if (!request) return;
		const current = navigation.current;
		setDownload({target, pending: true});
		void request.then(error => {
			setDownload(prev => prev?.target === target ? {target, pending: false, error} : prev);
			if (!error && navigation.current === current && locateDownloaded.current) setReload({target, navigation: current});
		});
	}, [id, target, downloads, readOnly]);
	const selectedFrame = paused && frame && location && "class" in location && location.frame === frame;
	useEffect(() => {
		if (prefs.autoDownload && selectedFrame && live && active && visible && !busy && !connection && !download) downloadSource(true);
	}, [prefs.autoDownload, selectedFrame, live, active, visible, busy, connection, download, downloadSource]);
	const caller = selectedFrame ? frames[frames.indexOf(frame) + 1] : undefined;

	const openFile = (file?: OpenSource) => {
		setLocation(!file ? undefined : file.origin === "project"
			? {path: file.path, module: file.module, line: file.line}
			: {class: file.class, line: file.line});
	};
	useEffect(() => {
		if (!active || !visible || editing) return;
		const keydown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !drawer) {setFind(false); return;}
			if (!(e.ctrlKey || e.metaKey) || e.altKey || e.defaultPrevented) return;
			const key = e.key.toLowerCase();
			if (key === "p" && !e.shiftKey) showTree("files");
			else if (key === "f" && e.shiftKey) showTree("code");
			else if (key === "f" && source && !drawer) {
				setFind(true);
				document.querySelector<HTMLInputElement>(".java-find input")?.select();
			} else return;
			e.preventDefault();
		};
		window.addEventListener("keydown", keydown);
		return () => window.removeEventListener("keydown", keydown);
	}, [active, visible, drawer, editing, source]);

	async function run(request: Promise<AppClient.Result<boolean>>) {
		setBusy(true);
		setError("");
		const response = await request;
		if (!response.success) setError(response.message);
		await refresh();
		setBusy(false);
		return response.success;
	}
	function toggle(point: Breakpoint, remove: boolean) {
		if (busy || readOnly) return;
		void run(remove ? debug(id, "clearBreakpoint", {class: point.class, line: point.line}) : debug(id, "setBreakpoint", point));
	}
	const context = paused && frame ? {thread, frame: frame.id, id} : undefined;
	const points = session?.breakpoints ?? [];
	const events = session?.events ?? [];
	const atFrame = paused && frame && source && source.class === frame.class.split("$")[0];
	const inspect = <>
		{paused && <>
			<Select aria-label="调试线程" style={{width: "100%"}} size="small" showSearch={{optionFilterProp: "label"}} value={thread || undefined}
				options={threads.map(t => ({value: t.id, label: t.name + " · " + t.id}))}
				onChange={value => {setThread(value); setFrames([]); selectFrame();}} />
			<div style={{maxHeight: 130, overflow: "auto", margin: "8px 0"}}>
				{frames.map(f => <Button type="text" block key={f.id} size="small" title={f.class + "." + f.method}
					style={{justifyContent: "start", background: frame?.id === f.id ? token.colorPrimaryBg : undefined}}
					onClick={() => {if (frame !== f) selectFrame(f); else setLocation({class: f.class, line: f.line, frame: f});}}>
					<Typography.Text ellipsis>{f.class.split(".").pop()}.{f.method} · {f.line}</Typography.Text>
				</Button>)}
			</div>
		</>}
		{!readOnly && <Typography.Text strong>监视</Typography.Text>}
		<div key={JSON.stringify([stop, thread, frame?.id])}>
			{!readOnly && <Watches context={context} expressions={expressions} change={change} />}
			{context && <>
				<Flex justify="space-between" align="center" style={{marginTop: 12}}>
					<Typography.Text strong>变量 · {variables.length}</Typography.Text>
					{!readOnly && <Button disabled={busy} size="small" onClick={async () => {
						if (await run(debug(id, "snapshot", {thread, frame: context.frame}))) setTab("events");
					}}>记录快照</Button>}
				</Flex>
				<Variables id={id} items={variables} />
			</>}
		</div>
		{!paused && <Typography.Paragraph type="secondary">暂停后查看调用栈和变量。</Typography.Paragraph>}
	</>;
	const breakpoints = points.length ? points.map(point => <div key={point.class + ":" + point.line}>
		<Button size="small" type="link" title={point.class} onClick={() => setLocation({class: point.class, line: point.line})}>
			{point.class.split(".").pop()} · {point.line}
		</Button>
		<Flex align="center" gap={4}>
			<Tag>{({bound: "已绑定", pending: "待绑定", invalid: "无可执行行"})[session?.bindings?.[point.class + ":" + point.line] ?? "pending"]}</Tag>
			<Tag>{({pause: "暂停", log: "日志", snapshot: "快照"})[point.kind]}</Tag>
			{!readOnly && <><Button size="small" type="text" onClick={() => setEditing(point)}>编辑</Button>
			<Button size="small" type="text" danger disabled={busy} onClick={() => toggle(point, true)}>移除</Button></>}
		</Flex>
		{point.condition && <div>条件 {point.condition}</div>}
		{point.message && <div>{point.message}</div>}
	</div>) : readOnly ? "暂无断点" : "点击行号添加断点，右键设置条件、日志或快照。";
	const history = events.length ? [...events].reverse().map(event => <div key={event.seq} style={{marginBottom: 8}}>
		{event.class && event.line && <Button type="link" size="small" onClick={() => setLocation({class: event.class!, line: event.line!})}>
			{event.class.split(".").pop()} · {event.line}
		</Button>}
		<div>{event.text}</div>
		{event.variables && <details><summary>快照 · {event.variables.length}</summary>
				<Variables items={event.variables} />
				{event.frames?.map(f => <Button key={f.id} type="link" size="small" block title={f.class + "." + f.method}
					style={{justifyContent: "start"}} onClick={() => setLocation({class: f.class, line: f.line})}>
					<Typography.Text ellipsis>{f.class.split(".").pop()}.{f.method} · {f.line}</Typography.Text>
				</Button>)}
			</details>}
	</div>) : "暂无调试事件";
	return <>
		<Flex wrap gap={6} align="center" style={{flexShrink: 0, maxHeight: "45%", overflowY: "auto"}}>
			<Button icon={<FolderOpenOutlined />} onClick={() => showTree("tree")}>源码树</Button>
			<Button icon={<SearchOutlined />} onClick={() => showTree("code")} title="搜索代码 Ctrl+Shift+F · 搜索文件 Ctrl+P">搜索</Button>
			{paused && frames.length > 0 && <Button icon={<AimOutlined />} onClick={() => {
				if (session.thread && thread !== session.thread) {returnToPause.current = true; setThread(session.thread); setFrames([]); selectFrame();}
				else selectFrame(frames[0]);
			}}>返回暂停位置</Button>}
			{session && <Tag color={paused ? "warning" : running ? "success" : "default"}>{labels[session.status]}</Tag>}
			{paused && session.remaining != null && <Typography.Text type="warning">{session.remaining} 秒后自动恢复</Typography.Text>}
			{readOnly ? <Tag>查询权限</Tag> : <>
			{paused ? <Button type="primary" disabled={busy} onClick={() => run(debug(id, "resume"))}>继续执行</Button>
				: <Button disabled={!running || busy} onClick={() => run(debug(id, "pause"))}>暂停执行</Button>}
			{(["over", "into", "out"] as const).map((kind, i) => <Button key={kind} disabled={!paused || busy || thread !== session?.thread}
				onClick={() => run(debug(id, "step", {kind, skipJdk: kind === "into" && prefs.skipJdk, skipDependencies: kind === "into" && prefs.skipDependencies}))}>{["单步跳过", "单步进入", "单步跳出"][i]}</Button>)}
			<Button disabled={!paused || busy || thread !== session?.thread}
				onClick={() => run(debug(id, "step", {kind: "into", skipJdk: false, skipDependencies: false}))}>强制单步进入</Button>
			<Popconfirm title="替换正在运行的类？" description="请先在外部重新编译。将加载 target/classes 中的字节码，结构变化需重启。"
				onConfirm={() => source && run(debug(id, "hotSwap", {class: source.class}))}>
				<Button disabled={busy || source?.origin !== "project" || source.module !== module || !(paused || running)}>热替换</Button>
			</Popconfirm></>}
			<Popover trigger="click" title="调试设置" content={<Flex vertical gap={6}>
				{([["skipJdk", "单步进入时跳过 JDK"], ["skipDependencies", "单步进入时跳过第三方依赖"],
					["follow", "暂停时自动切换文件"], ["center", "自动居中定位代码行"], ["locate", "源码树跟随当前文件"]] as const)
					.map(([key, label]) => <Checkbox key={key} checked={prefs[key]} onChange={e => setPrefs({...prefs, [key]: e.target.checked})}>{label}</Checkbox>)}
				{!readOnly && <>
					<Checkbox checked={prefs.autoDownload} onChange={e => setPrefs({...prefs, autoDownload: e.target.checked})}>暂停时自动下载缺失的依赖源码</Checkbox>
					<Checkbox checked={prefs.locateDownloaded} onChange={e => setPrefs({...prefs, locateDownloaded: e.target.checked})}>下载后自动定位到源码</Checkbox>
				</>}
			</Flex>}><Button icon={<SettingOutlined />} aria-label="调试设置" /></Popover>
		</Flex>
		{(connection || error || session?.error) && <Alert type="error" style={{maxHeight: "25%", overflowY: "auto"}} key={connection || error || session?.error} title={connection || error || session?.error} closable={!!error} onClose={() => setError("")} />}
		<Flex className="debug-panes" gap={12} style={{flex: 1, minHeight: 0}}>
			<Flex vertical gap={6} style={{flex: "2 1 360px", minWidth: 0}}>
				{!!files.length && <Tabs size="small" type="editable-card" hideAdd style={{flexShrink: 0, minWidth: 0}}
					activeKey={source ? sourceKey(source) : ""} onChange={key => openFile(files.find(f => sourceKey(f) === key))}
					onEdit={(key, action) => {
						if (action !== "remove") return;
						const rest = files.filter(f => sourceKey(f) !== key);
						setFiles(rest);
						if (source && sourceKey(source) === key) openFile(rest.at(-1));
					}}
					items={files.map(f => ({key: sourceKey(f), label: <span title={f.label + " · " + f.path}>
						{f.path.split("/").pop()}{f.origin === "jdk" ? " · JDK" : f.origin === "dependency" ? " · 依赖" : ""}
					</span>}))} />}
				{source && location ? <>
					<Flex align="center" gap={4}>
						<Tag color={source.origin === "project" ? "default" : "blue"} style={{maxWidth: "44%", overflow: "hidden", textOverflow: "ellipsis"}} title={source.label}>{source.label}</Tag>
						<Typography.Text ellipsis={{tooltip: source.path}}>{source.path}</Typography.Text>
						<Button size="small" type="text" aria-label="文件内查找" title="文件内查找 Ctrl+F" icon={<SearchOutlined />} onClick={() => setFind(!find)} />
						<Button size="small" type="text" aria-label="重读源码" icon={<ReloadOutlined />} onClick={() => setReload({})} />
					</Flex>
					{find && <FileFind key={sourceKey(source)} source={source} close={() => setFind(false)}
						jump={line => setMatch({line})} />}
					<DebugSource center={prefs.center} bindings={session?.bindings} readOnly={readOnly} key={JSON.stringify([sourceKey(source), stop, thread, frame?.id])} id={id} source={source}
						current={atFrame ? frame.line : undefined} focus={match ?? location} points={points}
						variables={atFrame ? variables : []} edit={setEditing} toggle={toggle} />
					<Typography.Text type="secondary" ellipsis={{tooltip: true}}>{readOnly ? "当前仅可查看已有断点和调试现场。" : "点击行号切换断点，右键编辑条件、日志或快照。"}</Typography.Text>
				</> : <Typography.Text type="secondary" style={{margin: "auto", overflow: "auto", overflowWrap: "anywhere"}}>{sourceError && location ? <Flex vertical gap={10}>
						<Typography.Text strong>{selectedFrame ? "暂停位置 · " + frame.class + "." + frame.method : "class" in location ? location.class : location.path} · {location.line > 0 ? "第 " + location.line + " 行" : "无行号"}</Typography.Text>
						{target && <Typography.Text copyable>{target.coordinate}</Typography.Text>}
						{download && download.target === target ? download.pending ? "正在下载依赖源码…" :
							download.error ? <Typography.Text type="danger">{download.error}</Typography.Text> : "下载完成，点击「重新读取」查看源码。" : sourceError}
						<Flex gap={6} wrap>
							{target && !readOnly && (!download || download.pending || download.error) &&
								<Button type="primary" loading={download?.pending} onClick={() => downloadSource(false)}>{download?.error ? "重试下载" : "下载源码"}</Button>}
							<Button disabled={download?.pending} onClick={() => setLocation({...location})}>重新读取</Button>
							{caller && <Button onClick={() => selectFrame(caller)}>返回上层调用</Button>}
						</Flex>
					</Flex> : (location ? "正在读取源码…" : "从源码树选择 Java 文件，或等待命中断点。")}</Typography.Text>}
			</Flex>
			<div className="debug-sidebar" style={{flex: "1 1 260px", minWidth: 0, overflow: "auto", overflowWrap: "anywhere"}}>
				<Tabs size="small" activeKey={tab} onChange={setTab} items={[
					{key: "inspect", label: "调用栈与变量", children: inspect},
					{key: "points", label: "断点 " + points.length, children: breakpoints},
					{key: "events", label: "事件 " + events.length, children: history},
				]} />
			</div>
		</Flex>
		<SourceBrowser module={module} id={id} open={!!drawer && active && visible} mode={drawer ?? "tree"} close={() => showTree(undefined)}
			autoLocate={prefs.locate} source={source} points={points} bindings={session?.bindings} error={error} busy={busy} readOnly={readOnly}
			toggle={toggle} edit={setEditing} select={(path, line, module) => {setLocation({path, line, module}); showTree(undefined);}} />
		{!readOnly && editing && active && <EditBreakpoint initial={editing} error={error} close={() => setEditing(undefined)} save={point => run(debug(id, "setBreakpoint", point))} />}
	</>;
}
