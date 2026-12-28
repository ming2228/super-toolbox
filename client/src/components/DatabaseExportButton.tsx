import {useEffect, useState, useSyncExternalStore} from "react";
import {DownloadOutlined} from "@ant-design/icons";
import {App, Button, Empty, Flex, Popconfirm, Popover, Typography, theme} from "antd";
import {canUseLocalExports} from "../http/apiBase.ts";
import {useJsonExportImport} from "../utils/useJsonExportImport.ts";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import {canClearExport, exportIndicator, running, type DatabaseExportQueue, type ExportTask} from "./databaseExportQueue.ts";
import "./DatabaseExportButton.css";

const labels = {
	running: "导出中", downloading: "下载中", saving: "保存中", cancelling: "取消中",
	success: "已完成", failed: "导出失败", cancelled: "已取消"
};

function ExportRow({task, queue, handleFile}: {
	task: ExportTask; queue: DatabaseExportQueue; handleFile: (id: number, action: "view" | "import") => Promise<void>
}) {
	const {token} = theme.useToken();
	const {stage, rows, totalRows} = task;
	const [expanded, setExpanded] = useState(false);
	const color = stage === "failed" ? token.colorError : stage === "success" ? token.colorSuccess :
		running(task) ? token.colorPrimary : token.colorTextSecondary;
	return <tr>
		<td>
			<div className="database-export-name" title={task.filename}>{task.filename}</div>
			<button className="database-export-sql" type="button" aria-expanded={expanded}
				title={expanded ? "收起语句" : "展开语句"} style={{color: token.colorTextSecondary}}
				onClick={() => setExpanded(!expanded)}>{expanded ? task.sql : task.sql.slice(0, 320).replace(/\s+/g, " ")}</button>
			{task.filter && <div className="database-export-detail">{task.filter}</div>}
			{task.readRows != null && <div className="database-export-detail">已读取 {task.readRows.toLocaleString()}{stage === "running" && totalRows != null && <> / {totalRows.toLocaleString()}</>} 行 · 已过滤 {task.filteredRows ?? 0} 行
				{!!task.filterErrors && <> · 过滤异常 {task.filterErrors} 行</>}
				{!!task.transformErrors && <> · 转换异常 {task.transformErrors} 个值</>}
			</div>}
			{task.stopWarning && <div className="database-export-detail" style={{color: token.colorWarningText}}>{task.stopWarning}</div>}
			{task.error && <div className="database-export-detail" style={{color: token.colorError}}>{task.error}</div>}
			{task.stopExpired && stage === "failed" &&
				<Popconfirm title="仅移除此条本地记录？"
					description="无法确认远程任务已停止。移除后将无法重试停止，请先核对数据库执行情况。"
					okText="仅移除记录" cancelText="保留" okButtonProps={{danger:true}}
					onConfirm={() => queue.removeExpired(task.id)}>
					<Button size="small" type="link" danger>移除本地记录</Button>
				</Popconfirm>}
		</td>
		<td>
			<div className="database-export-count">已导出 {rows.toLocaleString()}{task.readRows == null && totalRows != null && <> / {totalRows.toLocaleString()}</>} 行</div>
			<span style={{fontSize: token.fontSizeSM, color}}>{task.retryStop && stage === "failed" ? "停止未确认" : labels[stage]}</span>
		</td>
		<td>
			{canUseLocalExports() && task.file && <Flex vertical align="center">
				<Button size="small" type="link" loading={task.action === "view"} disabled={!!task.action}
					onClick={() => handleFile(task.id, "view")}>查看文件</Button>
				{task.file.format === "json" && <Button type="link" size="small" loading={task.action === "import"}
					disabled={!!task.action} onClick={() => handleFile(task.id, "import")}>导入 JSON 编辑器</Button>}
			</Flex>}
			{(stage === "running" || stage === "downloading" || stage === "cancelling" || task.retryStop) &&
				<Popconfirm title={stage === "downloading" ? "确认取消下载？" : "确认停止导出？"}
					description={task.filename} okText="确认停止" cancelText="继续" okButtonProps={{danger:true}}
					disabled={stage === "cancelling"} onConfirm={() => queue.cancel(task.id)}>
					<Button size="small" type="text" danger disabled={stage === "cancelling"}>{task.retryStop ? "重试停止" : "取消"}</Button>
				</Popconfirm>}
		</td>
	</tr>;
}

export default function DatabaseExportButton({queue}: {queue: DatabaseExportQueue}) {
	const {token} = theme.useToken();
	const active = useKeepAliveActive();
	const tasks = useSyncExternalStore(queue.subscribe, queue.snapshot);
	const indicator = exportIndicator(tasks);
	const [open, setOpen] = useState(false);
	const {message} = App.useApp();
	const importJson = useJsonExportImport();
	const changeOpen = (visible: boolean) => {
		queue.setViewing(visible);
		setOpen(visible);
	};
	const handleFile = async (id: number, action: "view" | "import") => {
		try {
			const imported = action === "import";
			if (await queue.useFile(id, imported ? importJson : undefined) && imported) changeOpen(false);
		} catch (error) {
			message.error(error instanceof Error ? error.message : action === "import" ? "导入失败，请重试" : "查看文件失败");
		}
	};
	useEffect(() => {
		if (!active) {
			queue.setViewing(false);
			setOpen(false);
		}
	}, [active, queue]);

	const label = indicator ? "导出任务 · " + labels[indicator] : "导出任务";
	return <Popover placement="bottomRight" trigger="click" open={open && active} onOpenChange={changeOpen}
		destroyOnHidden arrow={false} content={<section className="database-export-list" aria-label="导出列表">
			<Flex justify="space-between" align="center">
				<Typography.Text strong>导出任务</Typography.Text>
				{tasks.some(canClearExport) &&
					<Button type="link" size="small" onClick={() => queue.clearFinished()}>清除已结束</Button>}
			</Flex>
			{tasks.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无导出任务" /> :
				<div className="database-export-scroll">
					<table style={{borderColor: token.colorSplit}}>
						<thead style={{background: token.colorBgElevated, color: token.colorTextSecondary}}>
							<tr><th>导出语句</th><th>导出进度</th><th>操作</th></tr>
						</thead>
						<tbody>{tasks.map(task => <ExportRow key={task.id} task={task} queue={queue} handleFile={handleFile} />)}</tbody>
					</table>
				</div>}
		</section>}>
		<Button type="text" size="small" className="database-export-button" aria-label="导出任务" title={label}
			aria-expanded={open} aria-description={label} icon={<>
				<DownloadOutlined />
				{indicator && <span className="database-export-dot" data-state={indicator}
					style={{color: indicator === "failed" ? token.colorError : token.colorSuccess}} />}
			</>} />
	</Popover>;
}
