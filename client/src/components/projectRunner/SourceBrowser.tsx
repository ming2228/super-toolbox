import {useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {Alert, Button, Drawer, Flex, Input, Segmented, Tree, Typography, theme, type InputRef} from "antd";
import {AimOutlined, FolderOutlined, ReloadOutlined, SearchOutlined} from "@ant-design/icons";
import {debug, type Breakpoint, type DebugState, type Entry, type Source, type SearchHit as Hit} from "./debugApi";
import {groupFiles, locateFile, packageNodes, readPackage} from "./sourceBrowserModel";
import "./SourceBrowser.css";

type Mode = "tree" | "files" | "code";
type Props = {
	id: string;
	open: boolean;
	mode: Mode;
	source?: Source;
	module?: string;
	autoLocate?: boolean;
	points: Breakpoint[];
	bindings?: DebugState["bindings"];
	error?: string;
	readOnly: boolean;
	busy: boolean;
	close: () => void;
	select: (path: string, line: number, module?: string) => void;
	toggle: (point: Breakpoint, remove: boolean) => void;
	edit: (point: Breakpoint) => void;
};

function moduleName(module?: string) {
	return module === "." ? "根模块" : module || "当前模块";
}

function Packages({id, module, path, select, active, autoLocate = true}: Pick<Props, "id" | "select" | "autoLocate" | "module"> &
	{path?: string; active: boolean}) {
	const panel = useRef<HTMLDivElement>(null);
	const position = useRef({top: 0, left: 0});
	const cache = useRef(new Map<string, Entry[]>());
	const [nodes, setNodes] = useState(() => packageNodes(cache.current));
	const [expanded, setExpanded] = useState<React.Key[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [scroll, setScroll] = useState(0);
	const lastPath = useRef<string | undefined>(undefined);
	const ticket = useRef(0);

	async function load(key: string, locate?: string) {
		const request = ++ticket.current;
		const directories = new Map(cache.current);
		setError("");
		setLoading(true);
		async function read(path: string) {
			const cached = directories.get(path);
			if (cached) return cached;
			const response = await debug(id, "sources", {path, module});
			if (!response.success) throw new Error(response.message);
			directories.set(path, response.result);
			return response.result;
		}
		try {
			const keys = locate ? await locateFile(locate, read) : undefined;
			if (!keys && key) await readPackage(key, read);
			if (!keys && !key) await read("");
			if (request !== ticket.current) return;
			if (keys) {
				setExpanded(prev => [...new Set([...prev, ...keys])]);
				setScroll(value => value + 1);
			}
		} catch (e) {
			if (request !== ticket.current) return;
			setExpanded(prev => prev.filter(k => k !== key));
			setError(String(e instanceof Error ? e.message : e));
		} finally {
			if (request === ticket.current) {
				cache.current = directories;
				setNodes(packageNodes(directories));
				setLoading(false);
			}
		}
	}

	useEffect(() => {
		if (!active) return;
		if (autoLocate && path && path !== lastPath.current) void load("", path);
		else if (!cache.current.has("")) void load("");
		lastPath.current = autoLocate ? path : undefined;
	}, [active, path, autoLocate]);

	useLayoutEffect(() => {
		if (active) panel.current?.scrollTo(position.current);
	}, [active]);

	useLayoutEffect(() => {
		if (!scroll) return;
		const timer = requestAnimationFrame(() => panel.current?.querySelector(".ant-tree-node-selected")?.scrollIntoView({block: "center"}));
		return () => cancelAnimationFrame(timer);
	}, [scroll]);

	return <div className="source-packages" hidden={!active}>
		<Flex gap={6} align="center" wrap>
			<Button size="small" icon={<AimOutlined />} disabled={!path || loading} onClick={() => void load("", path)}>定位当前文件</Button>
			<Button size="small" disabled={loading} onClick={() => setExpanded([])}>全部折叠</Button>
			<Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => {
				cache.current.clear();
				setExpanded([]);
				void load("", autoLocate ? path : undefined);
			}}>刷新</Button>
		</Flex>
		<Typography.Text type="secondary" ellipsis={{tooltip: true}}>{moduleName(module)} · src/main/java</Typography.Text>
		{error && <Alert type="error" title={error} />}
		<div className="source-scroll" ref={panel} onScroll={({currentTarget}) => {
			if (active) position.current = {top: currentTarget.scrollTop, left: currentTarget.scrollLeft};
		}}>
			{!nodes.length && !error && (loading ? "正在读取目录…" : "没有 Java 源文件")}
			<Tree.DirectoryTree treeData={nodes} selectedKeys={path ? [path] : []} expandedKeys={expanded}
				onExpand={(keys, {node, expanded}) => {
					if (loading) return;
					setExpanded(keys);
					if (expanded && !node.children) void load(node.key);
				}}
				onSelect={(_, {node}) => {if (node.isLeaf) select(node.key, 1, module);}} />
		</div>
	</div>;
}

type Results = {items: Hit[]; truncated: boolean};

function Highlight({text, start, end}: Hit) {
	return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

function Search({props, kind, input}: {props: Props; kind: "files" | "code"; input: React.RefObject<InputRef | null>}) {
	const {token} = theme.useToken();
	const {id, open, select, points, bindings, busy, readOnly, toggle, edit} = props;
	const [query, setQuery] = useState("");
	const [all, setAll] = useState(true);
	const [options, setOptions] = useState({caseSensitive: false, whole: false, regex: false});
	const [results, setResults] = useState<Results>();
	const completed = useRef("");
	const [error, setError] = useState("");
	const [cursor, setCursor] = useState(0);
	const [folded, setFolded] = useState(new Set<string>());
	const list = useRef<HTMLDivElement>(null);
	const files = kind === "files";
	const groups = useMemo(() => groupFiles(results?.items ?? []), [results]);
	const items = useMemo(() => groups.filter(g => !folded.has(JSON.stringify([g[0].module, g[0].path]))).flat(), [groups, folded]);
	const current = items[cursor];
	const markers = new Map(points.map(p => [p.class + ":" + p.line, p]));
	function choose(hit: Hit) { select(hit.path, hit.line || 1, hit.module); }

	useEffect(() => {
		if (!open) return;
		const signature = JSON.stringify([id, kind, query, all, options]);
		if (signature === completed.current) return;
		completed.current = "";
		setResults(undefined);
		setFolded(new Set());
		setError("");
		setCursor(0);
		if (!query.trim()) return;
		let stale = false;
		const timer = window.setTimeout(async () => {
			const response = await debug(id, "search", {kind, query, all, ...options});
			if (stale) return;
			if (response.success) {completed.current = signature; setResults(response.result);}
			else setError(response.message);
		}, 260);
		return () => {stale = true; window.clearTimeout(timer);};
	}, [open, id, kind, query, all, options]);

	useLayoutEffect(() => {
		list.current?.querySelector("[aria-current=true]")?.scrollIntoView({block: "nearest"});
	}, [current]);

	return <>
		<Input ref={input} allowClear prefix={<SearchOutlined />} placeholder={files ? "输入文件名或路径" : "输入要查找的代码"}
			value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => {
				if (e.nativeEvent.isComposing || !current) return;
				if (e.key === "Enter") choose(current);
				if (e.key === "ArrowUp" || e.key === "ArrowDown") {
					e.preventDefault();
					setCursor((cursor + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length);
				}
			}} />
		<Flex gap={6} wrap align="center">
			<Segmented size="small" options={["全项目", "当前模块"]} value={all ? "全项目" : "当前模块"} onChange={value => setAll(value === "全项目")} />
			{([["caseSensitive", "Aa", "区分大小写"], ["whole", "W", "全词匹配"], ["regex", ".*", "正则表达式"]] as const).map(([key, label, title]) =>
				<Button key={key} size="small" type={options[key] ? "primary" : "default"} aria-pressed={options[key]} title={title}
					aria-label={title} onClick={() => setOptions({...options, [key]: !options[key]})}>{label}</Button>)}
		</Flex>
		{error ? <Alert type="error" title={error} /> : <Typography.Text type="secondary" role="status">
			{!query.trim() ? "↑ ↓ 选择结果，Enter 打开文件" : !results ? "正在搜索…" :
				`${groups.length} 个文件${files ? "" : " · " + results.items.length + " 处匹配"}${results.truncated ? " · 仅显示部分结果，请缩小范围" : ""}`}
		</Typography.Text>}
		{!files && !readOnly && items.length > 0 && <Typography.Text type="secondary">点击行号切换断点，右键编辑断点</Typography.Text>}
		<div ref={list} className="source-scroll">
			{groups.map(group => {
				const first = group[0];
				const groupKey = JSON.stringify([first.module, first.path]);
				return <div key={groupKey} className="source-group">
					{!files && <button type="button" className="source-file-heading" aria-expanded={!folded.has(groupKey)}
						onClick={() => {
							const next = new Set(folded);
							if (!next.delete(groupKey)) next.add(groupKey);
							setFolded(next);
							setCursor(0);
						}}>{folded.has(groupKey) ? "▸" : "▾"} {moduleName(first.module)} · {first.path} ({group.length})</button>}
					{!folded.has(groupKey) && group.map((hit, index) => {
						const key = hit.class + ":" + hit.line;
						const marker = markers.get(key);
						const point: Breakpoint = marker ?? {class: hit.class, line: hit.line, kind: "pause"};
						const status = bindings?.[key] ?? (marker ? "pending" : undefined);
						const state = status && {bound: "已绑定", pending: "待绑定", invalid: "无效"}[status];
						const symbol = marker && {pause: "●", log: "◆", snapshot: "■"}[marker.kind];
						return <div className="source-hit" key={index} aria-current={current === hit}
							style={{background: current === hit ? token.colorPrimaryBg : undefined}}
							onContextMenu={e => {if (!files && !busy && !readOnly) {e.preventDefault(); edit(point);}}}>
							{!files && <button type="button" className="source-point" disabled={busy || readOnly}
								title={readOnly ? state : "点击切换断点，右键编辑"}
								aria-label={`${readOnly ? "" : marker ? "移除断点 " : "添加断点 "}第 ${hit.line} 行 ${state ?? ""}`}
								onClick={() => toggle(point, !!marker)}>
								<b style={{color: status === "pending" ? token.colorWarning : token.colorError}}>{symbol}</b> {hit.line}
								{marker && state && <small>{state}</small>}
							</button>}
							<button type="button" className="source-match" onClick={() => choose(hit)}>
								{files && <small>{moduleName(hit.module)}</small>}
								<code><Highlight {...hit} /></code>
							</button>
						</div>;
					})}
				</div>;
			})}
		</div>
	</>;
}

export default function SourceBrowser(props: Props) {
	const {open, mode, id, source, close, select, autoLocate, error} = props;
	const [tab, setTab] = useState(mode);
	const input = useRef<InputRef>(null);
	const project = source?.origin === "project" ? source : undefined;
	const module = project?.module ?? props.module;
	useLayoutEffect(() => {if (open) setTab(mode);}, [open, mode]);
	useEffect(() => {
		if (open && tab !== "tree") input.current?.focus({cursor: "all"});
	}, [open, tab]);

	return <Drawer title="Java 源码" placement="left" open={open} onClose={close}
		resizable defaultSize={490} styles={{wrapper: {minWidth: "min(330px, 100vw)", maxWidth: "100vw"}}}
		classNames={{body: "source-browser"}} afterOpenChange={shown => {if (shown) input.current?.focus({cursor: "all"});}}>
		<Segmented<Mode> block options={[
			{value: "tree", label: "源码树", icon: <FolderOutlined />},
			{value: "files", label: "查找文件"},
			{value: "code", label: "搜索代码"},
		]} value={tab} onChange={setTab} />
		{error && <Alert type="error" title={error} />}
		<Packages key={JSON.stringify([id, module])} id={id} module={module} path={project?.path}
			active={open && tab === "tree"} select={select} autoLocate={autoLocate} />
		{tab !== "tree" && <Search key={id} props={props} kind={tab} input={input} />}
	</Drawer>;
}
