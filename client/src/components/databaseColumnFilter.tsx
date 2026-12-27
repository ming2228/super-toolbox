import {useMemo, useState} from "react";
import {CloseOutlined, CodeOutlined, FilterFilled, FilterOutlined, LockOutlined} from "@ant-design/icons";
import {Button, Checkbox, Flex, Input, Typography} from "antd";
import type {ColumnType} from "antd/es/table";
import type {DatabaseCell} from "../../../shared/databaseManager.ts";

export function databaseCellText(value: DatabaseCell | undefined): string {
	if (value == null) return "NULL";
	if (typeof value === "string") return value;
	return value.kind === "binary" ? `二进制 · ${value.bytes} B` : value.text + "…";
}

export function databaseCellSingleLine(text: string): string {
	return text.replace(/\r\n?|\n/g, "↵");
}

export function databaseCellFilterKey(value: DatabaseCell | undefined): string {
	if (value == null) return "null";
	if (typeof value === "string") return "text:" + value;
	return value.kind === "binary" ? "binary:" + value.bytes : "truncated:" + value.text;
}

type ScriptMode = "filter" | "transform";
type ColumnValueFilterProps = {
	name: string;
	index: number;
	rows: readonly {cells: DatabaseCell[]}[];
	selected?: ReadonlySet<string>;
	onApply: (selected?: ReadonlySet<string>) => void;
	scriptFilter: boolean;
	transformed: boolean;
	scriptsDisabled?: boolean;
	hasDraft?: boolean;
	onScript: (mode: ScriptMode, clear: boolean) => void;
};

export function ColumnValueFilter({name, index, rows, selected, onApply, scriptFilter = false, transformed = false, scriptsDisabled, hasDraft, onScript}:
	Pick<ColumnValueFilterProps, "name" | "index" | "rows" | "selected" | "onApply"> & Partial<ColumnValueFilterProps>) {
	const options = useMemo(() => {
		const values = new Map<string, string>();
		for (const {cells} of rows) {
			const value = cells[index];
			const key = databaseCellFilterKey(value);
			if (!values.has(key)) values.set(key, value == null ? "NULL（空值）" : value === "" ? "（空字符串）" : databaseCellText(value));
		}
		return [...values];
	}, [rows, index]);
	const [search, setSearch] = useState("");
	const [checked, setChecked] = useState<ReadonlySet<string>>(() => selected ?? new Set(options.map(([key]) => key)));
	const term = search.trim().toLowerCase();
	const matching = term ? options.filter(([, text]) => text.toLowerCase().includes(term)) : options;
	const checkedCount = matching.filter(([key]) => checked.has(key)).length;
	const allMatching = matching.length > 0 && checkedCount === matching.length;
	const toggle = (keys: string[], include: boolean) => {
		setChecked((previous) => {
			const next = new Set(previous);
			for (const key of keys) {
				if (include) next.add(key);
				else next.delete(key);
			}
			return next;
		});
	};
	const canApply = options.length > 0 && checked.size > 0;
	const apply = () => {
		if (canApply) onApply(options.every(([key]) => checked.has(key)) ? undefined : checked);
	};

	const scriptButton = (mode: ScriptMode, label: string, active: boolean) =>
		<Flex gap={2} align="center">
			<Button icon={<CodeOutlined />} size="small" type={active ? "primary" : "default"}
				disabled={scriptsDisabled} onClick={() => onScript?.(mode, false)}>{label}</Button>
			{active && <Button size="small" type="text" title={`清除${label}`} aria-label={`清除${label}`}
				icon={<CloseOutlined />} disabled={scriptsDisabled} onClick={() => onScript?.(mode, true)} />}
		</Flex>;
	return <Flex className="database-local-filter" vertical gap={8}>
		{onScript && <Flex gap={8} wrap>
			{scriptButton("filter", "脚本过滤", scriptFilter)}
			{scriptButton("transform", "脚本转换", transformed)}
		</Flex>}
		{hasDraft && <Typography.Text type="secondary">请先提交或放弃修改，再调整脚本</Typography.Text>}
		<Typography.Text strong>原始值筛选</Typography.Text>
		<Input autoFocus allowClear aria-label={`${name} 本地筛选`} placeholder="搜索候选值…" value={search}
			onChange={(event) => setSearch(event.target.value)} onPressEnter={apply} />
		<Checkbox checked={allMatching} indeterminate={checkedCount > 0 && !allMatching} disabled={!matching.length}
			onChange={(event) => toggle(matching.map(([key]) => key), event.target.checked)}>
			{term ? "全选搜索结果" : "全选"}
		</Checkbox>
		<div className="database-local-filter-values" role="group" aria-label={`${name} 候选值`}>
			{matching.length ? matching.map(([key, text]) => <Checkbox key={key} checked={checked.has(key)}
				onChange={(event) => toggle([key], event.target.checked)}>
				<span className="database-local-filter-value" title={text}>{text}</span>
			</Checkbox>) : <Typography.Text type="secondary">{term ? "没有匹配的值" : "当前页没有值"}</Typography.Text>}
		</div>
		<Flex justify="end" gap={6}>
			<Button size="small" onClick={() => onApply()}>清除原值筛选</Button>
			<Button size="small" type="primary" disabled={!canApply} onClick={apply}>确定</Button>
		</Flex>
	</Flex>;
}

export function databaseColumnFilter<Row>(props: ColumnValueFilterProps): ColumnType<Row> {
	const {name, selected, onApply, scriptFilter, transformed, onScript} = props;
	const modes = [selected && "原始值筛选", scriptFilter && "脚本过滤", transformed && "脚本转换（只读）"].filter(Boolean);
	return {
		filteredValue: null,
		filtered: modes.length > 0,
		filterOnClose: false,
		filterIcon: (active) => <span title={`${name} 本地筛选 ${modes.join("、")}`}>
			{transformed && <LockOutlined aria-label="脚本转换列只读" />}
			{scriptFilter && <CodeOutlined aria-label="已启用脚本过滤" />}
			{active ? <FilterFilled /> : <FilterOutlined />}
		</span>,
		filterDropdown: ({visible, close}) => visible && <ColumnValueFilter {...props} onScript={(mode, clear) => {
			close();
			onScript(mode, clear);
		}} onApply={(values) => {
			onApply(values);
			close();
		}} />,
	};
}
