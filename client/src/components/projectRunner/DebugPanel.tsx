import {useCallback, useEffect, useRef, useState} from "react";
import {Alert, Button, Drawer, Flex, Input, Modal, Popconfirm, Radio, Select, Tabs, Tag, Typography, theme} from "antd";
import {FolderOpenOutlined, ReloadOutlined} from "@ant-design/icons";
import {useKeepAliveActive} from "../../layout/keepAliveActive";
import {debug, type Breakpoint, type DebugState, type Frame, type Source, type Variable} from "./debugApi";
import DebugSource, {SourceTree} from "./DebugSource";
import {Variables, Watches} from "./DebugVariables";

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

type Location = {class: string; line: number} | {path: string; line: number};
const labels = {idle: "未调试", running: "调试中", paused: "已暂停", starting: "连接中", failed: "调试失败"};

export default function DebugPanel({id, live, readOnly}: {id: string; live: boolean; readOnly: boolean}) {
	const active = useKeepAliveActive();
	const {token} = theme.useToken();
	const [session, setSession] = useState<DebugState>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [connection, setConnection] = useState("");
	const [editing, setEditing] = useState<Breakpoint>();
	const [tab, setTab] = useState("inspect");
	const [drawer, showTree] = useState(false);
	const [source, setSource] = useState<Source>();
	const [location, setLocation] = useState<Location>();
	const [sourceError, setSourceError] = useState("");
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

	function selectFrame(next?: Frame) {
		setFrame(next);
		setVariables([]);
		if (next) setLocation({class: next.class, line: next.line});
	}

	useEffect(() => {
		if (!thread || !paused) return;
		let stale = false;
		void debug(id, "frames", {thread}).then(response => {
			if (stale) return;
			if (!response.success) return setError(response.message);
			setFrames(response.result);
			selectFrame(response.result[0]);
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

	useEffect(() => {
		if (!location) return;
		let stale = false;
		setSourceError("");
		setSource(prev => prev && ("class" in location ? location.class.split("$")[0] === prev.class : location.path === prev.path) ? prev : undefined);
		void debug(id, "source", "class" in location ? {class: location.class} : {path: location.path}).then(response => {
			if (stale) return;
			setSource(response.success ? response.result : undefined);
			setSourceError(response.success ? "" : response.message);
		});
		return () => {stale = true;};
	}, [id, location]);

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
					onClick={() => {if (frame !== f) selectFrame(f); else setLocation({class: f.class, line: f.line});}}>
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
			<Button icon={<FolderOpenOutlined />} onClick={() => showTree(true)}>源码树</Button>
			{session && <Tag color={paused ? "warning" : running ? "success" : "default"}>{labels[session.status]}</Tag>}
			{paused && session.remaining != null && <Typography.Text type="warning">{session.remaining} 秒后自动恢复</Typography.Text>}
			{readOnly ? <Tag>查询权限</Tag> : <>
			{paused ? <Button type="primary" disabled={busy} onClick={() => run(debug(id, "resume"))}>继续执行</Button>
				: <Button disabled={!running || busy} onClick={() => run(debug(id, "pause"))}>暂停执行</Button>}
			{(["over", "into", "out"] as const).map((kind, i) => <Button key={kind} disabled={!paused || busy || thread !== session?.thread}
				onClick={() => run(debug(id, "step", {kind}))}>{["单步跳过", "单步进入", "单步跳出"][i]}</Button>)}
			<Popconfirm title="替换正在运行的类？" description="请先在外部重新编译。将加载 target/classes 中的字节码，结构变化需重启。"
				onConfirm={() => source && run(debug(id, "hotSwap", {class: source.class}))}>
				<Button disabled={busy || !source || !(paused || running)}>热替换</Button>
			</Popconfirm></>}
		</Flex>
		{(connection || error || session?.error) && <Alert type="error" style={{maxHeight: "25%", overflowY: "auto"}} key={connection || error || session?.error} title={connection || error || session?.error} closable={!!error} onClose={() => setError("")} />}
		<Flex className="debug-panes" gap={12} style={{flex: 1, minHeight: 0}}>
			<Flex vertical gap={6} style={{flex: "2 1 360px", minWidth: 0}}>
				{source && location ? <>
					<Flex align="center" gap={4}>
						<Typography.Text ellipsis={{tooltip: source.path}}>{source.path}</Typography.Text>
						<Button size="small" type="text" aria-label="重读源码" icon={<ReloadOutlined />} onClick={() => setLocation({...location})} />
					</Flex>
					<DebugSource readOnly={readOnly} key={JSON.stringify([source.path, stop, thread, frame?.id])} id={id} source={source}
						current={atFrame ? frame.line : undefined} focus={location} points={points}
						variables={atFrame ? variables : []} edit={setEditing} toggle={toggle} />
					<Typography.Text type="secondary" ellipsis={{tooltip: true}}>{readOnly ? "当前仅可查看已有断点和调试现场。" : "点击行号切换断点，右键编辑条件、日志或快照。"}</Typography.Text>
				</> : <Typography.Text type="secondary" style={{margin: "auto", overflow: "auto", overflowWrap: "anywhere"}}>{sourceError || (location ? "正在读取源码…" : "从源码树选择 Java 文件，或等待命中断点。")}</Typography.Text>}
			</Flex>
			<div className="debug-sidebar" style={{flex: "1 1 260px", minWidth: 0, overflow: "auto", overflowWrap: "anywhere"}}>
				<Tabs size="small" activeKey={tab} onChange={setTab} items={[
					{key: "inspect", label: "调用栈与变量", children: inspect},
					{key: "points", label: "断点 " + points.length, children: breakpoints},
					{key: "events", label: "事件 " + events.length, children: history},
				]} />
			</div>
		</Flex>
		<Drawer open={drawer && active} title="Java 源码" placement="left" onClose={() => showTree(false)}>
			<SourceTree id={id} path={source?.path} select={path => {setLocation({path, line: 1}); showTree(false);}} />
		</Drawer>
		{!readOnly && editing && active && <EditBreakpoint initial={editing} error={error} close={() => setEditing(undefined)} save={point => run(debug(id, "setBreakpoint", point))} />}
	</>;
}
