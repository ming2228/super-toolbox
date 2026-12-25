import {useEffect, useState, useSyncExternalStore} from "react";
import {DownloadOutlined} from "@ant-design/icons";
import {Button, Empty, Flex, Popover, Typography, theme} from "antd";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import {exportIndicator, running, type DatabaseExportQueue, type ExportTask} from "./databaseExportQueue.ts";
import "./DatabaseExportButton.css";

const labels = {
	running: "导出中", downloading: "下载中", saving: "保存中", cancelling: "取消中",
	success: "已完成", failed: "导出失败", cancelled: "已取消"
};

function ExportRow({task, queue}: {task: ExportTask; queue: DatabaseExportQueue}) {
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
			{task.error && <div className="database-export-detail" style={{color: token.colorError}}>{task.error}</div>}
		</td>
		<td>
			<div className="database-export-count">{rows.toLocaleString()} / {totalRows?.toLocaleString() ?? "—"} 行</div>
			<span style={{fontSize: token.fontSizeSM, color}}>{labels[stage]}</span>
		</td>
		<td>
			{(stage === "running" || stage === "downloading" || stage === "cancelling") &&
				<Button size="small" type="text" danger disabled={stage === "cancelling"} onClick={() => queue.cancel(task.id)}>取消</Button>}
		</td>
	</tr>;
}

export default function DatabaseExportButton({queue}: {queue: DatabaseExportQueue}) {
	const {token} = theme.useToken();
	const active = useKeepAliveActive();
	const tasks = useSyncExternalStore(queue.subscribe, queue.snapshot);
	const indicator = exportIndicator(tasks);
	const [open, setOpen] = useState(false);
	const changeOpen = (visible: boolean) => {
		queue.setViewing(visible);
		setOpen(visible);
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
				{tasks.some(t => !running(t)) &&
					<Button type="link" size="small" onClick={() => queue.clearFinished()}>清除已结束</Button>}
			</Flex>
			{tasks.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无导出任务" /> :
				<div className="database-export-scroll">
					<table style={{borderColor: token.colorSplit}}>
						<thead style={{background: token.colorBgElevated, color: token.colorTextSecondary}}>
							<tr><th>导出语句</th><th>导出进度</th><th>操作</th></tr>
						</thead>
						<tbody>{tasks.map(task => <ExportRow key={task.id} task={task} queue={queue} />)}</tbody>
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
