import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {CloseOutlined, PlusOutlined, SearchOutlined} from "@ant-design/icons";
import {Button, Flex, Input, Select, Tooltip, Typography} from "antd";
import type {DatabaseColumn, TableCondition, TableFilter} from "../../../shared/databaseManager.ts";
import {filterSummary, operators, prepareFilter, valueCount} from "./databaseTableFilter.ts";

const options = Object.entries(operators).map(([value, label]) => ({value, label}));
const newRow = (id: number, column: string): TableCondition & {id: number} =>
	({id, column, op: "contains", values: ["", ""]});

export default function DatabaseTableFilters({columns, busy, applied, onApply}: {
	columns: DatabaseColumn[]; busy: boolean; applied?: TableFilter; onApply: (filter?: TableFilter) => void;
}) {
	const first = columns.find(c => c.writable)?.name ?? columns[0]?.name ?? "";
	const next = useRef(applied?.conditions.length ?? 1);
	const list = useRef<HTMLDivElement>(null);
	const scrollToNew = useRef(false);
	const [rows, setRows] = useState(() => applied?.conditions.map((condition, id) => ({
		...condition, id, values: [condition.values[0] ?? "", condition.values[1] ?? ""]
	})) ?? [newRow(0, first)]);
	const [mode, setMode] = useState<TableFilter["mode"]>(applied?.mode ?? "all");
	useLayoutEffect(() => {
		if (scrollToNew.current && list.current) list.current.scrollTop = list.current.scrollHeight;
		scrollToNew.current = false;
	}, [rows.length]);
	const fields = useMemo(() => columns.map(({name, comment, type}) => ({
		label: name, value: name, search: name + " " + comment,
		title: [name, type, comment].filter(Boolean).join(" · ")
	})), [columns]);
	const {where, error} = prepareFilter(mode, rows);
	const dirty = error || JSON.stringify(where) !== JSON.stringify(applied);
	const change = (id: number, patch: Partial<TableCondition>) =>
		setRows(current => current.map(row => row.id === id ? {...row, ...patch} : row));
	const add = () => {
		const column = fields.find(f => !rows.some(row => row.column === f.value))?.value ?? first;
		scrollToNew.current = true;
		setRows([...rows, newRow(next.current++, column)]);
	};
	const submit = () => {
		if (!busy && !error) onApply(where);
	};
	const reset = () => {
		setRows([newRow(next.current++, first)]);
		setMode("all");
		if (applied) onApply();
	};

	return <Flex className="database-filter" gap={8} wrap align="start">
		{rows.length > 1 && <Select aria-label="条件关系" disabled={busy} value={mode} onChange={setMode}
			options={[{value: "all", label: "全部满足 (AND)"}, {value: "any", label: "任一满足 (OR)"}]} />}
		<Flex ref={list} vertical gap={6} className="database-filter-rows">
			{rows.map(({id, column, op, values}, index) =>
				<Flex key={id} gap={6} wrap align="center">
					<Select className="database-filter-column" aria-label="筛选字段" disabled={busy} value={column}
						showSearch={{optionFilterProp: "search"}} popupMatchSelectWidth={380} options={fields}
						optionRender={({data}) => <span title={data.title}>{data.title}</span>}
						onChange={column => change(id, {column})} />
					<Select aria-label="比较方式" style={{width: 126}} disabled={busy} value={op}
						options={options} onChange={op => change(id, {op})} />
					{valueCount(op) > 0 && <Flex className="database-filter-values" align="center" gap={6}>
						{Array.from({length: valueCount(op)}, (_, i) =>
							<Input key={i} aria-label={op === "between" ? (i ? "结束值" : "起始值") : "筛选值"}
								placeholder={op === "between" ? (i ? "结束值" : "起始值") : "输入筛选值"}
								disabled={busy} value={values[i]} allowClear maxLength={1000}
								onChange={e => change(id, {values: values.map((v, n) => n === i ? e.target.value : v)})}
								onPressEnter={e => {if (!e.nativeEvent.isComposing) submit();}} />)}
					</Flex>}
					{rows.length > 1 && <Button type="text" icon={<CloseOutlined />} disabled={busy}
						aria-label={`删除条件 ${index + 1}`} onClick={() => setRows(rows.filter(row => row.id !== id))} />}
				</Flex>)}
		</Flex>
		<Flex align="center" wrap gap={6}>
			<Button icon={<PlusOutlined />} disabled={busy || rows.length >= 20}
				onClick={add}>添加条件</Button>
			<Button type="primary" icon={<SearchOutlined />} disabled={busy || !!error} onClick={submit}>查询</Button>
			<Button disabled={busy} onClick={reset}>重置</Button>
			{dirty && <Tooltip title={applied ? filterSummary({where: applied}) : "当前未筛选"}>
				<Typography.Text type="secondary">{error || "待查询"}</Typography.Text>
			</Tooltip>}
		</Flex>
	</Flex>;
}
