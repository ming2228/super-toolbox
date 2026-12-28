import {useLayoutEffect, useMemo, useRef, useState, type ReactNode} from "react";
import {CloseOutlined, CopyOutlined, PlusOutlined, SearchOutlined} from "@ant-design/icons";
import {App, Button, Flex, Input, Select, Tag, Tooltip, Typography} from "antd";
import type {DatabaseColumn, TableCondition, TableFilter, TableJoin} from "../../../shared/databaseManager.ts";
import {copyToClipboard} from "../utils/utils.ts";
import {filterSql, filterSummary, multiple, operators, prepareFilter, valueCount} from "./databaseTableFilter.ts";

const options = Object.entries(operators).map(([value, label]) => ({value, label}));
const joins = [{value:"and", label:"且 AND"}, {value:"or", label:"或 OR"}];
type Item = {id:number} & (TableCondition | {mode:TableFilter["mode"]; join?:TableJoin; conditions:Item[]});

function MultiValues({values, disabled, change}: {
	values:string[]; disabled:boolean; change:(values:string[]) => void;
}) {
	// The last entry is the editable token. Include it in the query even before blur.
	const [draft, setDraft] = useState("");
	const tags = draft ? values.slice(0, -1) : values;
	const update = (text: string, commit = false) => {
		const parts = text.split(/[,，\r\n]+/);
		const tail = commit ? "" : parts.pop() ?? "";
		setDraft(tail);
		const next = [...tags, ...parts.map(v => v.trim()).filter(Boolean)];
		if (tail) next.push(tail.trim());
		change(next);
	};
	return <div className="database-filter-tags">
		{tags.map((text, i) => <Tag key={i} closable={!disabled}
			onClose={event => {event.preventDefault(); change(values.filter((_, n) => n !== i));}}>{text}</Tag>)}
		<Input aria-label="多值筛选" variant="borderless" value={draft} disabled={disabled}
			placeholder={tags.length ? "继续添加" : "输入或粘贴，逗号或换行分隔"}
			onChange={e => update(e.target.value)}
			onPaste={e => {
				const text = e.clipboardData.getData("text");
				if (!/[,，\r\n]/.test(text)) return;
				e.preventDefault();
				const input = e.currentTarget;
				update(draft.slice(0, input.selectionStart ?? 0) + text + draft.slice(input.selectionEnd ?? 0), true);
			}}
			onBlur={() => {if (draft) update(draft, true);}}
			onPressEnter={e => {if (!e.nativeEvent.isComposing) update(draft, true);}}
			onKeyDown={e => {if (e.key === "Backspace" && !draft) change(tags.slice(0,-1));}}/>
	</div>;
}

export default function DatabaseTableFilters({columns, busy, applied, onApply}: {
	columns: DatabaseColumn[]; busy: boolean; applied?: TableFilter; onApply: (filter?: TableFilter) => void;
}) {
	const {message} = App.useApp();
	const next = useRef(0);
	const list = useRef<HTMLDivElement>(null);
	const scrollTo = useRef<number | undefined>(undefined);
	const [preview, setPreview] = useState(false);
	const [rows, setRows] = useState<Item[]>(() => {
		const restore = (group:TableFilter): Item[] => group.conditions.map((item, i) => {
			const id = next.current++;
			const join = i ? item.join ?? (group.mode === "any" ? "or" : "and") : undefined;
			return "conditions" in item ? {id, join, mode:"all", conditions:restore(item)} : {...item, id, join};
		});
		return applied ? restore(applied) : [];
	});
	useLayoutEffect(() => {
		if (scrollTo.current === undefined) return;
		list.current?.querySelector(`[data-filter-id="${scrollTo.current}"]`)?.scrollIntoView({block:"nearest"});
		scrollTo.current = undefined;
	}, [rows]);
	const fields = useMemo(() => columns.map(({name, comment, type}) => ({
		label:name, value:name, search:name + " " + comment, title:[name, type, comment].filter(Boolean).join(" · ")
	})), [columns]);
	const {where, error} = prepareFilter("all", rows);
	const dirty = error || JSON.stringify(where) !== JSON.stringify(applied);
	const canQuery = !busy && !!where && !error;
	const sql = where && preview ? filterSql(where) : "";
	const submit = () => {if (canQuery) onApply(where);};
	const reset = () => {
		setRows([]);
		setPreview(false);
		onApply();
	};
	const used:string[] = [];
	function collect(items:Item[]) {
		for (const item of items) {
			if ("conditions" in item) collect(item.conditions);
			else used.push(item.column);
		}
	}
	collect(rows);

	function renderGroup(items:Item[], replace:(items:Item[]) => void, depth:number): ReactNode {
		const add = (group:boolean) => {
			const column = fields.find(f => !used.includes(f.value))?.value ?? fields[0]?.value ?? "";
			const leaf:Item = {id:next.current++, column, op:"contains", values:["",""]};
			const item:Item = group ? {id:next.current++, mode:"all", conditions:[leaf]} : leaf;
			scrollTo.current = leaf.id;
			replace([...items, {...item, join:"and"}]);
		};
		const controls = <Flex align="center" wrap gap={6}>
			<Button size={depth ? "small" : "middle"} icon={<PlusOutlined />} disabled={busy || used.length >= 20}
				onClick={() => add(false)}>添加条件</Button>
			{depth < 3 && <Button size={depth ? "small" : "middle"} icon={<PlusOutlined />} disabled={busy || used.length >= 20}
				onClick={() => add(true)}>添加条件组</Button>}
		</Flex>;
		const content = items.map((item, index) => {
			const change = (updated:Item) => replace(items.map(row => row.id === item.id ? updated : row));
			const remove = () => replace(items.filter(row => row.id !== item.id));
			const link = item.join ?? "and";
			const connector = !index ? <span className="database-filter-spacer"/> :
				<Select aria-label="条件关系" className={"database-filter-join join-" + link} disabled={busy}
					value={link} onChange={join => change({...item, join})} options={joins}/>;
			const close = <Button type="text" icon={<CloseOutlined />} disabled={busy}
				aria-label={("conditions" in item ? "删除条件组 " : "删除条件 ") + (index+1)} onClick={remove}/>;
			if ("conditions" in item) return <div className="database-filter-line" key={item.id}>
				{connector}
				<div className="database-filter-group">
					{renderGroup(item.conditions, conditions => conditions.length ? change({...item, conditions}) : remove(), depth+1)}
				</div>
				{close}
			</div>;
			const {column, op, values} = item;
			return <div className="database-filter-line" key={item.id} data-filter-id={item.id}>
				{connector}
				<Flex className="database-filter-fields" gap={6} wrap>
					<Select className="database-filter-column" aria-label="筛选字段" disabled={busy} value={column}
						showSearch={{optionFilterProp:"search"}} popupMatchSelectWidth={380} options={fields}
						optionRender={({data}) => <span title={data.title}>{data.title}</span>}
						onChange={column => change({...item, column})}/>
					<Select aria-label="比较方式" style={{width:148}} disabled={busy} value={op} options={options}
						onChange={value => {
							const visible = multiple(op) ? values : values.slice(0, valueCount(op));
							const nextValues = multiple(value) ? visible.filter(Boolean) : visible.slice(0, valueCount(value));
							change({...item, op:value, values:nextValues});
						}}/>
					<Flex className="database-filter-values" gap={6}>
						{multiple(op) ? <MultiValues values={values} disabled={busy} change={values => change({...item, values})}/> :
							Array.from({length:valueCount(op)}, (_, i) => {
								const label = op === "between" ? (i ? "结束值" : "起始值") : "筛选值";
								return <Input key={i} aria-label={label} placeholder={op === "between" ? label : "输入筛选值"}
									disabled={busy} value={values[i] ?? ""} allowClear maxLength={1000}
									onChange={e => {
										const updated = Array.from({length:valueCount(op)}, (_, n) => values[n] ?? "");
										updated[i] = e.target.value;
										change({...item, values:updated});
									}}
									onPressEnter={e => {if (!e.nativeEvent.isComposing) submit();}}/>;
							})}
					</Flex>
				</Flex>
				{close}
			</div>;
		});
		if (depth) return <>{content}{controls}</>;
		return <>
			{items.length > 0 && <div ref={list} className="database-filter-rows">{content}</div>}
			<Flex align="center" wrap gap={6}>
				{controls}
				<Button type="primary" icon={<SearchOutlined />} disabled={!canQuery} onClick={submit}>查询</Button>
				<Button onClick={reset}>重置</Button>
				{!!items.length && <Button type="text" aria-expanded={preview} onClick={() => setPreview(!preview)}>SQL 预览</Button>}
				{dirty && <Tooltip title={applied ? filterSummary({where: applied}) : "当前未筛选"}>
					<Typography.Text type="secondary">{error || "待查询"}</Typography.Text>
				</Tooltip>}
			</Flex>
			{preview && !!items.length && <div className="database-filter-preview">
				<pre>{sql || error}</pre>
				<Button size="small" icon={<CopyOutlined/>} disabled={!sql} onClick={() => {
					void copyToClipboard(sql).then(() => message.success("已复制 SQL"), () => message.error("复制失败"));
				}}>复制 SQL</Button>
			</div>}
		</>;
	}
	return <div className="database-filter">{renderGroup(rows, items => {
		if (!items.length && applied) return reset();
		if (!items.length) setPreview(false);
		setRows(items);
	}, 0)}</div>;
}
