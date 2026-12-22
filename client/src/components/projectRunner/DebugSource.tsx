import {useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {Alert, Flex, Popover, Tree, Typography, theme} from "antd";
import {useVirtualizer} from "@tanstack/react-virtual";
import {debug, type Breakpoint, type Entry, type Source, type Variable} from "./debugApi";
import {javaLines} from "./javaHighlight";
import {Value} from "./DebugVariables";
import "./DebugSource.css";

type Node = {key: string; title: string; isLeaf: boolean; children?: Node[]};

function nodes(entries: Entry[], directories: Map<string, Entry[]>): Node[] {
	return entries.map(({path, name, directory}) => ({
		key: path, title: name, isLeaf: !directory,
		children: directories.has(path) ? nodes(directories.get(path)!, directories) : undefined,
	}));
}

export function SourceTree({id, path, select}: {id: string; path?: string; select: (path: string) => void}) {
	const [directories, setDirectories] = useState(new Map<string, Entry[]>());
	const [error, setError] = useState("");
	const data = useMemo(() => nodes(directories.get("") ?? [], directories), [directories]);
	async function load(key: string) {
		const response = await debug(id, "sources", {path: key});
		setError(response.success ? "" : response.message);
		if (response.success) setDirectories(prev => new Map(prev).set(key, response.result));
		else throw new Error(response.message);
	}
	useEffect(() => {void load("").catch(() => {});}, [id]);
	return <>
		{error && <Alert type="error" title={error} />}
		{!directories.has("") && !error && "正在读取目录…"}
		{directories.has("") && !data.length && "没有 Java 源文件"}
		<Tree.DirectoryTree treeData={data} selectedKeys={path ? [path] : []}
			loadData={node => load(node.key)} onSelect={(_, {node}) => {if (node.isLeaf) select(node.key);}} />
	</>;
}

type Props = {
	readOnly: boolean;
	id: string;
	source: Source;
	current?: number;
	focus: {line: number};
	points: Breakpoint[];
	variables: Variable[];
	edit: (point: Breakpoint) => void;
	toggle: (point: Breakpoint, remove: boolean) => void;
};

export default function DebugSource({readOnly, id, source, current, focus, points, variables, edit, toggle}: Props) {
	const {token} = theme.useToken();
	const panel = useRef<HTMLDivElement>(null);
	const lines = useMemo(() => javaLines(source.text), [source.text]);
	const scroll = useVirtualizer({count: lines.length, getScrollElement: () => panel.current, estimateSize: () => 24, overscan: 12});
	useLayoutEffect(() => {
		if (focus.line > 0 && focus.line <= lines.length) scroll.scrollToIndex(focus.line - 1, {align: "center"});
	}, [focus, scroll, lines]);
	const values = new Map(variables.map(v => [v.name, v]));
	const markers = new Map(points.filter(p => p.class === source.class).map(p => [p.line, p]));
	return <div ref={panel} className="java-source" style={{background: token.colorBgLayout, color: token.colorText}}>
		<div style={{height: scroll.getTotalSize()}}>
			<div style={{width: "max-content", minWidth: "100%", paddingTop: scroll.getVirtualItems()[0]?.start ?? 0}}>
				{scroll.getVirtualItems().map(({index}) => {
					const line = index + 1;
					const marker = markers.get(line);
					const point = marker ?? {class: source.class, line, kind: "pause"};
					const inline = new Set<Variable>();
					const content = lines[index].map(({className, text}, i) => {
						if (!values.size || className?.match(/comment|string/)) return <span key={i} className={className ?? ""}>{text}</span>;
						return <span key={i} className={className ?? ""}>{text.split(/([$_\p{L}][\p{L}\p{N}_$]*)/u).map((word, j) => {
							const variable = values.get(word);
							if (!variable) return word;
							inline.add(variable);
							return <Popover key={j} content={<div style={{maxWidth: 420, maxHeight: 320, overflow: "auto"}}><Value id={id} variable={variable} /></div>}>
								<span className="java-variable">{word}</span>
							</Popover>;
						})}</span>;
					});
					return <Flex key={line} align="center" style={{height: 24, background: current === line ? token.colorWarningBgHover
						: focus.line === line ? token.colorPrimaryBg : marker ? token.colorErrorBg : undefined}}>
						<button type="button" disabled={readOnly} aria-label={readOnly ? `第 ${line} 行` : `${marker ? "移除" : "添加"}断点 第 ${line} 行`}
							title={readOnly ? undefined : "点击切换断点，右键编辑条件、日志或快照"}
							style={{color: token.colorTextSecondary, background: token.colorBgContainer}}
							onClick={() => toggle(point, !!marker)} onContextMenu={e => {if (!readOnly) {e.preventDefault(); edit(point);}}}>
							<b style={{color: marker ? token.colorError : token.colorWarning}}>
								{marker ? marker.kind === "log" ? "◆" : marker.kind === "snapshot" ? "■" : "●" : current === line ? "▶" : ""}
							</b>{line}
						</button>
						<code>{content}</code>
						{[...inline].map(v => <Typography.Text type="secondary" key={v.name} ellipsis={{tooltip: v.value}}
							style={{font: "inherit", paddingLeft: 18, maxWidth: 250}}>{v.name} = {v.value}</Typography.Text>)}
					</Flex>;
				})}
			</div>
		</div>
	</div>;
}
