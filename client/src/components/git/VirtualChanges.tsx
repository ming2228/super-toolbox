import {submoduleBlock} from "../../../../shared/gitSubmodule.ts";
import {useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MouseEvent as RowMouseEvent, type SetStateAction} from "react";
import {useVirtualizer} from "@tanstack/react-virtual";
import {FileTextOutlined, SearchOutlined} from "@ant-design/icons";
import {Checkbox, Dropdown, Flex, Input, Tag, Typography, theme} from "antd";
import type {WorkspaceFile} from "../../http/git";

const {Text} = Typography;
const rowHeight = 38;

type Props = {
	files: WorkspaceFile[];
	checked: string[];
	setChecked: Dispatch<SetStateAction<string[]>>;
	selectedPath: string | null;
	onSelect: (file: WorkspaceFile) => void;
	stagedOnly: boolean;
	operationActive: boolean;
	conflicts: string[];
	showChecks: boolean;
	commitDisabled: boolean;
	discardDisabled: boolean;
	onDiscard: (files: WorkspaceFile[]) => void;
	workspaceReady: boolean;
};

export function filterChanges(files: WorkspaceFile[], query: string) {
	const needle = query.toLowerCase();
	return needle ? files.filter(file =>
		file.path.toLowerCase().includes(needle) || file.oldPath?.toLowerCase().includes(needle)) : files;
}

export function toggleMatches(checked: string[], matches: WorkspaceFile[], select: boolean) {
	if (!select) {
		const remove = new Set(matches.map(file => file.path));
		return checked.filter(path => !remove.has(path));
	}
	const next = new Set(checked);
	for (const file of matches) next.add(file.path);
	return [...next];
}

export function checkRange(checked: string[], selectable: WorkspaceFile[], anchor: string | undefined, path: string) {
	const end = selectable.findIndex(file => file.path === path);
	if (end < 0) return checked;
	const start = anchor === undefined ? -1 : selectable.findIndex(file => file.path === anchor);
	if (start < 0) return toggleMatches(checked, [selectable[end]], true);
	return toggleMatches(checked, selectable.slice(Math.min(start,end), Math.max(start,end)+1), true);
}

export function VirtualChanges({files, checked, setChecked, selectedPath, onSelect, stagedOnly, operationActive,
	conflicts, showChecks, commitDisabled, discardDisabled, onDiscard, workspaceReady}: Props) {
	const {token} = theme.useToken();
	const panel = useRef<HTMLDivElement>(null);
	const anchor = useRef<string | undefined>(undefined);
	const [query, setQuery] = useState("");
	const matches = useMemo(() => filterChanges(files, query), [files, query]);
	const selectable = useMemo(() => matches.filter(file => (!stagedOnly || file.staged) && !submoduleBlock(file.submodule)), [matches, stagedOnly]);
	const selected = useMemo(() => new Set(checked), [checked]);
	useLayoutEffect(() => { anchor.current = undefined; }, [query,stagedOnly,operationActive]);
	const select = (file: WorkspaceFile, range: boolean, toggle: boolean) => {
		if (operationActive || !showChecks || commitDisabled || submoduleBlock(file.submodule)) return;
		const start = anchor.current;
		if (!range || !start) anchor.current = file.path;
		if (range) setChecked(prev => checkRange(prev,selectable,start,file.path));
		else if (toggle) setChecked(prev => toggleMatches(prev,[file],!prev.includes(file.path)));
	};
	const clickRow = (file: WorkspaceFile, event: RowMouseEvent) => {
		const toggle = event.ctrlKey || event.metaKey;
		if (stagedOnly && !file.staged && (event.shiftKey || toggle)) return;
		onSelect(file);
		select(file, event.shiftKey, toggle);
	};
	const conflicting = useMemo(() => new Set(conflicts), [conflicts]);
	const count = useMemo(() => {
		if (!query) return checked.length;
		let total = 0;
		for (const file of selectable) if (selected.has(file.path)) total++;
		return total;
	}, [query, checked, selectable, selected]);
	const scroll = useVirtualizer({
		count: matches.length, getScrollElement: () => panel.current, estimateSize: () => rowHeight, overscan: 5
	});
	useLayoutEffect(() => {
		scroll.scrollToOffset(0);
	}, [query, scroll]);

	return <>
		{!!files.length && <Flex vertical gap={6} style={{padding: 10, flex: "none", borderBottom: `1px solid ${token.colorBorderSecondary}`}}>
			<Input allowClear prefix={<SearchOutlined/>} size="small" placeholder="搜索文件路径" aria-label="搜索文件路径"
				value={query} onChange={event => setQuery(event.target.value)}
				suffix={query && <Text type="secondary" style={{fontSize: 12}}>匹配 {matches.length}</Text>}/>
			{!operationActive && <Flex align="center" justify="space-between" wrap gap={4}>
				<Checkbox checked={count === selectable.length && !!count} disabled={commitDisabled || !selectable.length}
					indeterminate={count > 0 && count < selectable.length}
					onChange={event => {
						anchor.current = undefined;
						const select = event.target.checked;
						setChecked(prev => toggleMatches(prev, selectable, select));
					}}>
					{query ? "全选匹配" : "全选"} · {count}/{selectable.length}
				</Checkbox>
				<Text type="secondary" style={{fontSize: 12}}>
					{query ? `共选 ${checked.length} 项` : stagedOnly ? "保留后续编辑" : "包含未暂存的修改"}
				</Text>
			</Flex>}
		</Flex>}
		<div ref={panel} className="git-file-list">
			{!matches.length ? (workspaceReady && <div className="git-file-hint">
				<FileTextOutlined/> {files.length ? "没有匹配的文件" : operationActive ? "没有待处理的文件" : "暂无改动文件"}
			</div>) : <div style={{height: scroll.getTotalSize(), position: "relative"}}>
				{scroll.getVirtualItems().map(({index, start}) => {
					const file = matches[index];
					const conflict = conflicting.has(file.path);
					const block = submoduleBlock(file.submodule);
					const label = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
					return <Dropdown key={file.path} trigger={operationActive ? [] : ["contextMenu"]}
						menu={{items:[
							{key:"one", label:"放弃此项", danger:true, disabled:discardDisabled || !!block, title:block || undefined},
							...(checked.length > 1 ? [{key:"checked", label:`放弃选中项（${checked.length}）`, danger:true,
								disabled:discardDisabled}] : [])
						], onClick:({key}) => onDiscard(key === "checked" ? files.filter(item => selected.has(item.path)) : [file])}}>
						<div className="git-change-row" onClick={event => clickRow(file,event)}
							onContextMenuCapture={event => {
								// macOS Chromium emits contextmenu instead of click for Ctrl + primary button.
								if (!event.ctrlKey || event.button !== 0) return;
								event.preventDefault();
								event.stopPropagation();
								clickRow(file,event);
							}}
							style={{
								position: "absolute", top: start, width: "100%", height: rowHeight, boxSizing: "border-box",
								display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", cursor: "pointer",
								background: file.path === selectedPath ? token.colorPrimaryBg : selected.has(file.path) ? token.controlItemBgActive : undefined
							}}>
							{showChecks && <Checkbox onClick={event => event.stopPropagation()} aria-label={`选择 ${file.path}`}
								disabled={commitDisabled || !!block || (stagedOnly && !file.staged) || (operationActive && file.staged)}
								checked={selected.has(file.path)}
								onChange={event => {
									if (operationActive) {
										const value = event.target.checked;
										setChecked(prev => toggleMatches(prev,[file],value));
									} else select(file, !!(event.nativeEvent as MouseEvent).shiftKey, true);
								}}/>}
							<Tag title={block || undefined} color={conflict || block ? "warning" : file.submodule ? "blue" : undefined}
								style={{margin: 0}}>{conflict ? "冲突" : file.submodule ? "子模块" : file.status}</Tag>
							<Text ellipsis title={label}>{label}</Text>
							{!operationActive && <Text style={{fontSize: 12, flexShrink: 0}} type={file.staged ? "success" : "secondary"}>
								{file.staged ? file.unstaged ? "部分暂存" : "已暂存" : "未暂存"}
							</Text>}
						</div>
					</Dropdown>;
				})}
			</div>}
		</div>
	</>;
}
