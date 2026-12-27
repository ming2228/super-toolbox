import {useState} from "react";
import {CheckOutlined, CodeOutlined, DownloadOutlined, LockOutlined, ReloadOutlined, UndoOutlined} from "@ant-design/icons";
import {App, Button, Flex, Modal, Tooltip, theme} from "antd";
import type {DatabaseCellEdits, DatabaseCellEditsResult, DatabaseEditColumn} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import DatabaseExportModal from "./DatabaseExportModal.tsx";
import type {DatabaseExportTarget} from "../http/databaseExport.ts";

export type DatabaseGridEditing = {
	connectionId: string;
	session: string;
	column: (index: number) => DatabaseEditColumn | undefined;
	onApplied: (result: DatabaseCellEditsResult) => void;
	onBusyChange?: (busy: boolean) => void;
};
export type DatabaseGridRefresh = {enabled: boolean; loading: boolean; onRefresh: () => void};

export default function DatabaseGridToolbar({editing, draft, gridBusy, onDiscard, exportTarget, refresh}: {
	editing?: DatabaseGridEditing;
	draft?: DatabaseCellEdits;
	gridBusy?: boolean;
	onDiscard: () => void;
	exportTarget?: () => DatabaseExportTarget;
	refresh: DatabaseGridRefresh;
}) {
	const {message} = App.useApp();
	const {token} = theme.useToken();
	const [operation, setOperation] = useState<"preview" | "apply">();
	const [preview, setPreview] = useState<{sql: string; input: DatabaseCellEdits}>();
	const [exporting, setExporting] = useState<DatabaseExportTarget>();
	const edit = !gridBusy && !operation && !exporting && editing && draft ? draft : undefined;

	const openPreview = async () => {
		if (!editing || !edit) return;
		setOperation("preview");
		editing.onBusyChange?.(true);
		setPreview(undefined);
		try {
			const response = await manager.previewCellEdits(editing.connectionId, edit);
			if (response.success) setPreview({sql: response.result.sql, input: edit});
			else void message.error(response.message);
		} finally {
			editing.onBusyChange?.(false);
			setOperation(undefined);
		}
	};

	const apply = async (input: DatabaseCellEdits) => {
		if (!editing || !edit) return;
		setOperation("apply");
		editing.onBusyChange?.(true);
		try {
			const response = await manager.applyCellEdits(editing.connectionId, input);
			if (!response.success) {
				void message.error(response.message);
				return;
			}
			setPreview(undefined);
			editing.onApplied(response.result);
			void message.success(response.result.pendingTransaction ? "已执行修改，等待事务提交" : "已执行修改");
		} finally {
			editing.onBusyChange?.(false);
			setOperation(undefined);
		}
	};

	return <>
		<Flex className="database-grid-toolbar database-cell-edit-controls" justify="space-between" gap={6}>
			<Flex gap={6} align="center">
				<Tooltip title={refresh.enabled ? "刷新结果" : "当前结果不支持单独刷新"}><Button size="small"
					icon={<ReloadOutlined />} aria-label="刷新结果" loading={refresh.loading}
					disabled={!refresh.enabled || gridBusy || Boolean(operation || exporting)} onClick={refresh.onRefresh} /></Tooltip>
				{editing ? <>
					<Tooltip title="修改预览"><Button size="small" icon={<CodeOutlined />} aria-label="修改预览"
						type={edit ? "primary" : "default"} disabled={!edit} loading={operation === "preview"} onClick={() => void openPreview()} /></Tooltip>
					<Tooltip title="执行修改"><Button size="small" icon={<CheckOutlined />} aria-label="执行修改"
						type={edit ? "primary" : "default"} disabled={!edit} loading={operation === "apply"} onClick={() => edit && void apply(edit)} /></Tooltip>
					<Tooltip title="放弃修改"><Button size="small" icon={<UndoOutlined />} aria-label="放弃修改" disabled={!edit}
						onClick={() => {
							setPreview(undefined);
							onDiscard();
						}} /></Tooltip>
				</> : <Tooltip title="只读模式" trigger={["hover", "focus"]}>
					<Flex component="span" align="center" justify="center" role="img" aria-label="只读模式" tabIndex={0}
						style={{
							boxSizing: "border-box", width: token.controlHeightSM, height: token.controlHeightSM,
							border: `${token.lineWidth}px ${token.lineType} ${token.colorBorder}`, borderRadius: token.borderRadiusSM,
							background: token.colorBgContainer, color: token.colorTextSecondary,
						}}>
						<LockOutlined aria-hidden="true" />
					</Flex>
				</Tooltip>}
			</Flex>
			<Tooltip title={exportTarget ? "导出数据" : "当前结果无法安全重放，请单独执行只读 SELECT 后导出"}>
				<span><Button size="small" icon={<DownloadOutlined />} aria-label="导出数据"
					disabled={gridBusy || Boolean(operation || exporting) || !exportTarget} onClick={() => setExporting(exportTarget?.())} /></span>
			</Tooltip>
		</Flex>
		{exporting && <DatabaseExportModal target={exporting} onClose={() => setExporting(undefined)} />}
		<Modal open={Boolean(preview && draft && preview.input === draft)} title="修改预览" wrapClassName="database-cell-edit-controls"
			width={700} okText="提交修改" cancelText="取消" confirmLoading={operation === "apply"} okButtonProps={{disabled: !edit}}
			closable={operation !== "apply"} maskClosable={operation !== "apply"} keyboard={operation !== "apply"}
			onCancel={() => {if (operation !== "apply") setPreview(undefined);}} onOk={() => preview && void apply(preview.input)}>
			<pre className="database-edit-sql">{preview?.sql}</pre>
		</Modal>
	</>;
}
