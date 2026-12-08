import {useState} from "react";
import {CheckOutlined, CodeOutlined, DownloadOutlined} from "@ant-design/icons";
import {App, Button, Flex, Modal, Tooltip} from "antd";
import type {DatabaseCell, DatabaseCellEdit, DatabaseCellEditResult} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import {downloadJsonFile} from "../utils/jsonFile.ts";
import type {LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";

export type DatabaseGridEditing = {
	connectionId: string;
	session: string;
	canEdit: (column: number) => boolean;
	onApplied: (edit: DatabaseCellEdit, result: DatabaseCellEditResult) => void;
	onBusyChange?: (busy: boolean) => void;
};

export default function DatabaseGridToolbar({editing, draft, gridBusy, columns, rows, exportName, loadCellText}: {
	editing?: DatabaseGridEditing;
	draft?: DatabaseCellEdit;
	gridBusy?: boolean;
	columns: string[];
	rows: DatabaseCell[][];
	exportName: string;
	loadCellText: LoadDatabaseCellText;
}) {
	const {message} = App.useApp();
	const [operation, setOperation] = useState<"preview" | "apply">();
	const [preview, setPreview] = useState<{sql: string; input: DatabaseCellEdit}>();
	const [exporting, setExporting] = useState(false);
	const edit = !gridBusy && !operation && editing && draft ? draft : undefined;

	const openPreview = async () => {
		if (!editing || !edit) return;
		setOperation("preview");
		setPreview(undefined);
		try {
			const response = await manager.previewCellEdit(editing.connectionId, edit);
			if (response.success) setPreview({sql: response.result.sql, input: edit});
			else void message.error(response.message);
		} finally {
			setOperation(undefined);
		}
	};

	const apply = async (input: DatabaseCellEdit) => {
		if (!editing || !edit) return;
		setOperation("apply");
		editing.onBusyChange?.(true);
		try {
			const response = await manager.applyCellEdit(editing.connectionId, input);
			if (!response.success) {
				void message.error(response.message);
				return;
			}
			setPreview(undefined);
			editing.onApplied(input, response.result);
			void message.success(response.result.pendingTransaction ? "已执行修改，等待事务提交" : "已执行修改");
		} finally {
			editing.onBusyChange?.(false);
			setOperation(undefined);
		}
	};

	const exportRows = async () => {
		setExporting(true);
		const controller = new AbortController();
		const texts = new Map<string, string>();
		try {
			const ids = new Set<string>();
			for (const row of rows) for (const cell of row) {
				if (!cell || typeof cell !== "object" || cell.kind !== "truncated") continue;
				if (!cell.textId) throw new Error("有字段的完整内容未保存在缓存中，请刷新后再导出");
				ids.add(cell.textId);
			}
			const queue = [...ids];
			const worker = async () => {
				for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
					const response = await loadCellText(id, controller.signal);
					if (!response.success) throw new Error(response.message);
					texts.set(id, response.result.text);
				}
			};
			await Promise.all(Array.from({length: Math.min(queue.length, 6)}, worker));
			const values = rows.map((row) => row.map((cell) => cell && typeof cell === "object" && cell.kind === "truncated"
				? texts.get(cell.textId!) : cell));
			downloadJsonFile(exportName, JSON.stringify({columns, rows: values}, null, 2));
		} catch (error) {
			controller.abort();
			void message.error(error instanceof Error ? error.message : "导出失败");
		} finally {
			setExporting(false);
		}
	};

	return <>
		<Flex className="database-grid-toolbar database-cell-edit-controls" justify="end" gap={6}>
			<Tooltip title="修改预览"><Button size="small" icon={<CodeOutlined />} aria-label="修改预览"
				type={edit ? "primary" : "default"} disabled={!edit} loading={operation === "preview"} onClick={() => void openPreview()} /></Tooltip>
			<Tooltip title="执行修改"><Button size="small" icon={<CheckOutlined />} aria-label="执行修改"
				type={edit ? "primary" : "default"} disabled={!edit} loading={operation === "apply"} onClick={() => edit && void apply(edit)} /></Tooltip>
			<Tooltip title="导出数据（当前页）"><Button size="small" icon={<DownloadOutlined />} aria-label="导出数据"
				disabled={gridBusy || !rows.length} loading={exporting} onClick={() => void exportRows()} /></Tooltip>
		</Flex>
		<Modal open={Boolean(preview && draft && preview.input === draft)} title="修改预览" wrapClassName="database-cell-edit-controls"
			width={700} okText="提交修改" cancelText="取消" confirmLoading={operation === "apply"} okButtonProps={{disabled: !edit}}
			closable={operation !== "apply"} maskClosable={operation !== "apply"} keyboard={operation !== "apply"}
			onCancel={() => {if (operation !== "apply") setPreview(undefined);}} onOk={() => preview && void apply(preview.input)}>
			<pre className="database-edit-sql">{preview?.sql}</pre>
		</Modal>
	</>;
}
