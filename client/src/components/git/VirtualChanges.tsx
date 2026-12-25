import {useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction} from "react";
import {useVirtualizer} from "@tanstack/react-virtual";
import {FileTextOutlined, SearchOutlined} from "@ant-design/icons";
import {Button, Checkbox, Flex, Input, Popconfirm, Tag, Typography, theme} from "antd";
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
	onDiscard: (file: WorkspaceFile) => void;
	workspaceReady: boolean;
	preflight: boolean;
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

export function VirtualChanges({files, checked, setChecked, selectedPath, onSelect, stagedOnly, operationActive,
	conflicts, showChecks, commitDisabled, discardDisabled, onDiscard, preflight, workspaceReady}: Props) {
	const {token} = theme.useToken();
	const panel = useRef<HTMLDivElement>(null);
	const [query, setQuery] = useState("");
	const matches = useMemo(() => filterChanges(files, query), [files, query]);
	const selectable = useMemo(() => stagedOnly ? matches.filter(file => file.staged) : matches, [matches, stagedOnly]);
	const selected = useMemo(() => new Set(checked), [checked]);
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
					const label = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
					return <div className="git-change-row" key={file.path} onClick={() => onSelect(file)}
						style={{
							position: "absolute", top: start, width: "100%", height: rowHeight, boxSizing: "border-box",
							display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", cursor: "pointer",
							background: file.path === selectedPath ? token.colorPrimaryBg : undefined
						}}>
						{showChecks && <Checkbox onClick={event => event.stopPropagation()} aria-label={`选择 ${file.path}`}
							disabled={commitDisabled || (stagedOnly && !file.staged) || (operationActive && file.staged)}
							checked={selected.has(file.path)}
							onChange={event => {
								const select = event.target.checked;
								setChecked(prev => select ? [...prev, file.path] : prev.filter(path => path !== file.path));
							}}/>}
						<Tag color={conflict ? "warning" : undefined} style={{margin: 0}}>{conflict ? "冲突" : file.status}</Tag>
						<Text ellipsis title={label}>{label}</Text>
						{!operationActive && <>
							<Text style={{fontSize: 12, flexShrink: 0}} type={file.staged ? "success" : "secondary"}>
								{file.staged ? file.unstaged ? "部分暂存" : "已暂存" : "未暂存"}
							</Text>
							<Popconfirm disabled={discardDisabled || preflight} title={`放弃 ${file.path} 的修改？`} okText="确认放弃" cancelText="取消" okButtonProps={{danger: true}}
								description={file.status === "A" ? "将从磁盘删除这个新增文件，无法撤销。" : "暂存区和工作区都将恢复到上次提交，无法撤销。"}
								onConfirm={() => onDiscard(file)}>
								<Button className="git-discard" size="small" type="text" danger disabled={discardDisabled}
									onClick={event => {event.stopPropagation(); if (preflight) void onDiscard(file);}}>放弃</Button>
							</Popconfirm>
						</>}
					</div>;
				})}
			</div>}
		</div>
	</>;
}
