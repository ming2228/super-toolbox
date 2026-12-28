import {memo, useCallback, useMemo, useState} from "react";
import {Alert, App, Button, Flex, Input, Segmented, Typography} from "antd";
import {saveDownload} from "../../utils/saveDownload";
import {copyToClipboard} from "../../utils/utils";
import {canUseLocalExports} from "../../http/apiBase";
import {useJsonExportImport} from "../../utils/useJsonExportImport";
import {textWorkbook} from "../httpClient/LoopExport";
import {errorText} from "./ResultPanel";
import {csvText, parseGrid, spreadsheetText} from "./table";
import {ChartPreview} from "./ChartPreview";

const GridRow = memo(function GridRow({row, i, spans, edit}: {
	row: string[]; i: number; spans: ReturnType<typeof parseGrid>["spans"];
	edit: (i: number, j: number, value: string) => void;
}) {
	const [active, setActive] = useState<number>();
	return <tr>{row.map((value, j) => {
		const span = spans.get(i + "," + j);
		if (span === null) return null;
		const label = "第 " + (i + 1) + " 行第 " + (j + 1) + " 列";
		return <td key={j} {...span} tabIndex={active === j ? -1 : 0} aria-label={label}
			onClick={() => setActive(j)}
			onKeyDown={event => { if (event.key === "Enter") setActive(j); }}
			style={{border:"1px solid #424242", background:i ? undefined : "#232f42", padding: "6px 10px",
				cursor:"text", whiteSpace:"pre-wrap", minWidth:100, maxWidth:420, overflowWrap:"anywhere"}}>
			{active === j ? <Input.TextArea aria-label={"编辑" + label} autoFocus autoSize value={value}
				onChange={e => edit(i, j, e.target.value)} onBlur={() => setActive(undefined)}
				onKeyDown={e => {
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
						e.preventDefault();
						e.stopPropagation();
						e.currentTarget.blur();
					}
				}} /> : value}
		</td>;
	})}</tr>;
});

export function TablePreview({text, name, chart}: {text: string; name: string; chart: boolean}) {
	const grid = useMemo(() => parseGrid(text), [text]);
	const [rows, setRows] = useState(grid.rows);
	const [busy, setBusy] = useState(false);
	const {message} = App.useApp();
	const openEditor = useJsonExportImport();
	const main = chart ? "数据表格" : "表格";
	const [view, setView] = useState(rows.length ? main : "原始结果");
	const edit = useCallback((i: number, j: number, value: string) => {
		setRows(old => {
			const next = old.slice();
			next[i] = old[i].slice();
			next[i][j] = value;
			return next;
		});
	}, []);
	const raw = view === "原始结果";
	const json = view === "JSON" ? JSON.stringify(rows, null, 2) : "";
	async function exportTable(format: "xlsx" | "csv" | "json" | "editor" | "txt") {
		setBusy(true);
		try {
			const filename = name + "." + (format === "editor" ? "json" : format);
			const blob = format === "xlsx" ? await textWorkbook(rows) : format === "csv"
				? new Blob([csvText(rows)], {type: "text/csv;charset=utf-8"})
				: format === "txt" ? new Blob([text], {type:"text/plain;charset=utf-8"})
				: new Blob([JSON.stringify(rows, null, 2)], {type: "application/json"});
			if (format === "editor") await openEditor(blob, filename);
			else await saveDownload(blob, filename);
		} catch (e) {
			message.error(errorText(e));
		} finally {
			setBusy(false);
		}
	}
	return <div className="ai-stack">
		{rows.length ? <Flex gap={8} align="center" wrap>
			<Segmented value={view} onChange={setView}
				options={[main, ...(chart ? ["图表预览"] : []), "JSON", "原始结果"]} />
			<span>{rows.length} 行 × {rows[0].length} 列</span>
		</Flex> : <Alert type="warning" showIcon title="未解析出有效表格或超过 2 万个单元格，已显示原始结果。" />}
		<Flex align="center" gap={6} wrap>
			<Button onClick={() => void copyToClipboard(raw ? text : json || spreadsheetText(rows))
				.then(() => message.success("已复制")).catch(e => message.error(errorText(e)))}>
				{raw ? "复制原文" : json ? "复制 JSON" : "复制表格"}
			</Button>
			{raw ? <Button disabled={busy} onClick={() => exportTable("txt")}>导出 TXT</Button> : <>
				{(["xlsx", "csv", "json"] as const).map(format => <Button key={format} disabled={busy}
					onClick={() => exportTable(format)}>导出 {format.toUpperCase()}</Button>)}
				{canUseLocalExports() && <Button disabled={busy} onClick={() => exportTable("editor")}>导入 JSON 编辑器</Button>}
			</>}
		</Flex>
		{raw || json ? <Input.TextArea aria-label={raw ? "识别结果" : "表格 JSON"} readOnly value={raw ? text : json}
			style={{minHeight:"38vh"}} /> : view === main ? <>
			<Typography.Text type="secondary">单击单元格编辑，复制后可粘贴到 Excel。复制与导出按当前页，合并区域仅左上角保留文字。</Typography.Text>
			<div style={{overflow:"auto", maxHeight:"60vh"}}>
				<table aria-label="表格预览" style={{borderCollapse:"collapse", width:"100%"}}>
					<tbody>{rows.map((row, i) => <GridRow key={i} row={row} i={i} spans={grid.spans} edit={edit} />)}</tbody>
				</table>
			</div>
		</> : <ChartPreview rows={rows} name={name} />}
	</div>;
}
