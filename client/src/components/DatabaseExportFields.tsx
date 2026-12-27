import {lazy, Suspense, useMemo, useRef, useState, type CSSProperties} from "react";
import {HolderOutlined} from "@ant-design/icons";
import {Button, Checkbox, Flex, Input, Spin, Typography, theme} from "antd";
import {moveColumn, type Grid, type Draft, type exportColumns} from "./databaseExportPlan.ts";
import type {ExportPlan} from "../http/databaseExport.ts";
import {databaseRowNumber} from "./databasePreview.ts";
import type {Mode} from "./databaseScripts.ts";
import {languages} from "./jsonEditor/scriptEngine.ts";
import "./DatabaseExportFields.css";

const ScriptDialog = lazy(() => import("./jsonEditor/ScriptDialog.tsx"));

type Props = {
	grid: Grid;
	exportPlan: ExportPlan;
	draft: Draft[];
	plan: ReturnType<typeof exportColumns>;
	onChange: (columns: Draft[]) => void;
};

export default function DatabaseExportFields({grid, draft, plan, exportPlan, onChange}: Props) {
	const {token} = theme.useToken();
	const [editing, setEditing] = useState<{index: number; mode: Mode}>();
	const dragging = useRef<number | null>(null);
	const scope = useMemo(() => new Set(grid.rows), [grid]);
	const count = draft.filter(c => c.selected).length;
	function patch(index: number, change: Partial<Draft>) {
		onChange(draft.map(c => c.index === index ? {...c, ...change} : c));
	}

	function script(column: Draft, mode: Mode) {
		const rule = column[mode];
		const transform = mode === "transform";
		const disabled = transform && !column.selected;
		const key = transform ? "transformOn" : "filterOn";
		const title = grid.fields[column.index].name + (transform ? " 脚本转换" : " 脚本过滤");
		return <Flex align="center" gap={6}>
			{rule && <Checkbox aria-label={`启用 ${title}`} checked={!disabled && column[key] !== false}
				disabled={disabled} onChange={event => patch(column.index, {[key]:event.target.checked})} />}
			<Button size="small" type="link" disabled={disabled} title={rule?.code ?? title} aria-label={`配置 ${title}`}
				onClick={() => setEditing({index: column.index, mode})}>
				{rule ? languages[rule.language] : "设置"}
			</Button>
		</Flex>;
	}

	return <Flex vertical gap={6}>
		<Flex wrap gap={10} align="center">
			<Typography.Text strong>导出字段（{count} / {draft.length}）</Typography.Text>
			<Button size="small" type="link" onClick={() => onChange(draft.map(({index, selected, alias}) => ({...grid.columns[index], selected, alias})))}>恢复表格配置</Button>
			{plan.error && <Typography.Text type="danger">{plan.error}</Typography.Text>}
		</Flex>
		<Typography.Text type="secondary">拖动调整顺序。未导出的字段仍可参与筛选。脚本预览对本页数据应用所有启用的过滤条件，行下标从查询首行计算，设置仅对本次导出生效。</Typography.Text>
		{grid.rows.some(row=>row.cells.some(cell=>typeof cell === "object" && cell?.kind === "binary")) &&
			<Typography.Text type="secondary">显示为二进制占位的值在跨列脚本中按 null 读取，直接过滤或转换按异常处理，保留原值时导出十六进制。</Typography.Text>}
		<div className="database-export-fields" style={{"--line":token.colorBorderSecondary, "--header":token.colorBgElevated,
			"--hover":token.colorFillQuaternary, "--accent":token.colorPrimary} as CSSProperties}>
			<table aria-label="导出字段">
				<thead><tr>
					<th style={{width:82}}><Checkbox aria-label="全选导出字段" checked={count === draft.length}
						indeterminate={count > 0 && count < draft.length}
						onChange={event => onChange(draft.map(c => ({...c, selected:event.target.checked})))}>全选</Checkbox></th>
					<th>字段名</th><th>导出名称</th>
					<th style={{width:134}}>脚本过滤</th>
					<th style={{width:134}}>脚本转换</th>
				</tr></thead>
				<tbody>{draft.map((column, position) => {
					const {index, selected, alias} = column;
					const {name, type} = grid.fields[index];
					const duplicate = selected && plan.duplicates.has(plan.columns[position].alias);
					return <tr key={index} onDragOver={event => {
						if (dragging.current !== null) {
							event.preventDefault();
							event.currentTarget.classList.add("drop-target");
						}
					}} onDragLeave={event => event.currentTarget.classList.remove("drop-target")}
						onDrop={event => {
							event.currentTarget.classList.remove("drop-target");
							if (dragging.current === null) return;
							event.preventDefault();
							onChange(moveColumn(draft, dragging.current, position));
							dragging.current = null;
						}}>
						<td><Flex align="center" gap={6}>
							<Button type="text" size="small" draggable icon={<HolderOutlined />} style={{cursor:"grab"}}
								title="拖动或按上下键调整顺序" aria-label={`调整 ${name} 顺序`}
								onKeyDown={event => {
									if (!["ArrowUp","ArrowDown"].includes(event.key)) return;
									event.preventDefault();
									onChange(moveColumn(draft, index, position + (event.key === "ArrowUp" ? -1 : 1)));
								}}
								onDragStart={event => {
									event.dataTransfer.effectAllowed = "move";
									event.dataTransfer.setData("text/plain", name);
									dragging.current = index;
								}} onDragEnd={() => {dragging.current = null;}} />
							<Checkbox aria-label={`导出 ${name}`} checked={selected}
								onChange={event => patch(index, {selected:event.target.checked})} />
						</Flex></td>
						<td title={`${name} · ${type}`}>{name}</td>
						<td><Input size="small" aria-label={`${name} 导出名称`} value={alias} disabled={!selected}
							placeholder={grid.columns[index].alias} status={duplicate ? "error" : undefined} onChange={event => patch(index,{alias:event.target.value})} /></td>
						<td>{script(column, "filter")}</td>
						<td>{script(column, "transform")}</td>
					</tr>;
				})}</tbody>
			</table>
		</div>
		{editing && <Suspense fallback={<Spin fullscreen />}>
			<ScriptDialog source={JSON.stringify(grid.rows.map(row => row.cells[editing.index]))} onClose={() => setEditing(undefined)}
				database={{...editing, exportPlan, exportOffset:databaseRowNumber(grid.page,0)-1, page:grid.page, rows:grid.rows, fields:grid.fields, loadCellText:grid.loadCellText, scope,
					selected:draft.find(c => c.index === editing.index)?.[editing.mode],
					apply:({index, mode, language, code, typed}) => {
						patch(index, {[mode]:{index, mode, language, code, typed}, [mode + "On"]:true});
						setEditing(undefined);
					}}} />
		</Suspense>}
	</Flex>;
}
