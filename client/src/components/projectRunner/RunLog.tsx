import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import {Alert, Checkbox, Flex, Input, Select, Typography, theme} from "antd";
import {SearchOutlined} from "@ant-design/icons";
import {useVirtualizer} from "@tanstack/react-virtual";
import {runner, type LogMode, type Project, type RunMode} from "../../http/projectRunner";
import {useKeepAliveActive} from "../../layout/keepAliveActive";
import {maxRows, mergeLogPage, pageBounds, type Direction, type LogPage} from "./logWindow";

const modeKey = "projectRunner.logMode";
const modes = [
	{value: "raw", label: "不脱敏"},
	{value: "sensitive", label: "仅敏感信息"},
	{value: "strict", label: "严格脱敏"},
] as const;

function initialMode(): LogMode {
	try {
		const value = sessionStorage.getItem(modeKey);
		return value === "sensitive" || value === "strict" ? value : "raw";
	} catch {
		return "raw";
	}
}

type LogProps = {restricted?: boolean; project: Project; onUpdate: (p: Project, previous: Project) => void};

export default function RunLog({tab, ...props}: LogProps & {tab: string}) {
	const [mode, setMode] = useState(initialMode);
	function switchMode(next: LogMode) {
		try { sessionStorage.setItem(modeKey, next); } catch { /* Session storage is optional. */ }
		setMode(next);
	}

	return (["normal", "debug"] as const).map(instance => {
		const label = instance === "normal" ? "运行日志" : "Debug 日志";
		const visible = tab === label;
		const generation = props.project[instance === "normal" ? "normalRun" : "debugRun"].generation;
		return <Flex key={instance} vertical gap={10} style={{display: visible ? "flex" : "none", flex: 1, minHeight: 230}}>
			<InstanceLog key={generation} {...props} instance={instance} visibleTab={visible} label={label} mode={props.restricted ? "strict" : mode} switchMode={switchMode} />
		</Flex>;
	});
}

function InstanceLog({project, instance, visibleTab, label, mode, switchMode, onUpdate, restricted}: LogProps & {
	instance: RunMode; visibleTab: boolean; label: string; mode: LogMode; switchMode: (mode: LogMode) => void;
}) {
	const {id, revision} = project;
	const latestProject = useRef(project);
	useLayoutEffect(() => {latestProject.current = project;}, [project]);
	const active = useKeepAliveActive() && visibleTab;
	const {token} = theme.useToken();
	const panel = useRef<HTMLDivElement>(null);
	const [page, setPage] = useState<LogPage>();
	const [follow, setFollow] = useState(true);
	const [query, setQuery] = useState("");
	const [search, setSearch] = useState("");
	const [error, setError] = useState("");
	const [request, setRequest] = useState(0);
	const direction = useRef<Direction>("tail");
	function fetchPage(next: Direction) {
		direction.current = next;
		setRequest(prev => prev + 1);
	}
	const previous = useRef<LogPage | undefined>(undefined);
	const lines = page?.lines;
	const getItemKey = useCallback((index: number) => lines![index].seq, [lines]);
	const scroll = useVirtualizer({
		count: lines?.length ?? 0, getScrollElement: () => panel.current, getItemKey,
		estimateSize: () => 22, overscan: 12, anchorTo: "end", scrollEndThreshold: 12,
	});

	useEffect(() => {
		const timer = window.setTimeout(() => setSearch(query), 250);
		return () => window.clearTimeout(timer);
	}, [query]);

	// Discard raw lines even in the hidden tab when redaction changes.
	useLayoutEffect(() => {
		previous.current = undefined;
		setPage(undefined);
		setError("");
		setFollow(true);
		direction.current = "tail";
	}, [id, mode, search]);

	const loading = useRef<Direction | undefined>(undefined);
	useLayoutEffect(() => {
		if (!active) return;
		let cancelled = false;
		let timer: number;
		async function read(direction: Direction) {
			const current = previous.current;
			const snapshot = latestProject.current;
			const {after, before} = pageBounds(current, direction);
			loading.current = direction;
			const {success, message, result} = await runner.logs(id, after, mode, instance, before, search);
			if (cancelled) return;
			loading.current = undefined;
			setError(success ? "" : message);
			if (!success) {
				timer = window.setTimeout(() => void read(direction), 4000);
				return;
			}
			onUpdate(result.project, snapshot);
			if (current && current.generation !== result.generation) {
				previous.current = undefined;
				setPage(undefined);
				setFollow(true);
				fetchPage("tail");
				return;
			}
			const next = mergeLogPage(current, result, direction);
			previous.current = next;
			setPage(next);
			if (direction !== "older" && (follow || (!next.hasNewer && next.lines.length < maxRows))) {
				timer = window.setTimeout(() => void read("newer"), next.hasNewer ? 0 : 800);
			}
		}
		const current = previous.current;
		const requested = direction.current;
		direction.current = "tail";
		if (!current) timer = window.setTimeout(() => void read("tail"), 0);
		else if (requested === "older" && current.hasOlder) void read("older");
		else if (requested === "newer" && current.hasNewer) void read("newer");
		else if ((follow || (!current.hasNewer && current.lines.length < maxRows))) void read("newer");
		return () => {cancelled = true; loading.current = undefined; window.clearTimeout(timer);};
	}, [active, mode, search, id, revision, instance, onUpdate, request, follow]);

	useLayoutEffect(() => {
		if (active && follow && lines?.length) scroll.scrollToEnd();
	}, [active, lines, follow, scroll]);

	function resume() {
		if (page?.hasNewer) {
			previous.current = undefined;
			setPage(undefined);
		}
		fetchPage("tail");
		setFollow(true);
	}

	function move(el: HTMLDivElement) {
		if (!active || !page?.lines.length) return;
		const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
		if (distance > 12 && follow) setFollow(false);
		if (el.scrollTop < 100 && page.hasOlder && distance > 12) {
			if (loading.current !== "older") fetchPage("older");
		} else if (distance < 100 && page.hasNewer && !loading.current) {
			fetchPage("newer");
		} else if (distance <= 12 && !follow && !page.hasNewer) resume();
	}

	return <>
		<Flex align="center" gap={10} wrap>
			<Typography.Text strong>{label}</Typography.Text>
			<Typography.Text type="secondary">共 {page?.latest ?? 0} 行{search && " · 筛选中"}</Typography.Text>
			<Input allowClear placeholder="搜索日志" prefix={<SearchOutlined />} value={query}
				onChange={event => setQuery(event.target.value)} style={{flex: "1 1 160px"}} />
			{restricted ? <Typography.Text type="secondary">严格脱敏</Typography.Text> :
				<Select<LogMode> aria-label="日志脱敏模式" style={{width: 138}} options={[...modes]}
					value={mode} onChange={switchMode} />}
			<Checkbox checked={follow} onChange={event => event.target.checked ? resume() : setFollow(false)}>自动滚动</Checkbox>
		</Flex>
		{error && <Alert showIcon type="error" title={error} />}
		<div ref={panel} tabIndex={0} aria-label={label} onScroll={event => move(event.currentTarget)}
			style={{flex: 1, minHeight: 180, overflow: "auto", overflowAnchor: "none", borderRadius: token.borderRadiusLG,
				background: token.colorBgLayout, padding: 14, whiteSpace: "pre-wrap", overflowWrap: "anywhere",
				font: "13px/1.65 ui-monospace, Menlo, Consolas, monospace"}}>
			{!lines?.length ? <Typography.Text type="secondary">{!page ? "正在加载日志…" : search ? "没有匹配的日志" : "等待日志输出…"}</Typography.Text> :
				<div style={{height: scroll.getTotalSize(), position: "relative"}}>
					{scroll.getVirtualItems().map(item => {
						const line = lines[item.index];
						return <div key={item.key} data-index={item.index} ref={scroll.measureElement}
							style={{display: "flex", gap: 12, position: "absolute", width: "100%", top: 0, left: 0, transform: `translateY(${item.start}px)`, minHeight: "1.65em",
								color: line.stream === "err" ? token.colorErrorText : line.stream === "system" ? token.colorInfoText : token.colorText}}>
							<span style={{flex: `0 0 ${Math.max(4, String(page?.latest ?? 0).length)}ch`, textAlign: "right",
								userSelect: "none", color: token.colorTextSecondary}}>{line.seq}</span>
							<span style={{minWidth: 0}}>{line.text}</span>
						</div>;
					})}
				</div>}
		</div>
	</>;
}
