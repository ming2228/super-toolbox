import {useEffect, useRef, useState} from "react";
import {Alert, App, Button, Flex, Modal, Tag, theme, Typography} from "antd";
import redis from "../../http/redis.ts";
import type {RedisSelection} from "../../utils/redisSelection.ts";
import {runBatchDelete, type BatchDeleteRow} from "./redisBatchDelete.ts";

type Target = {
	scope: string;
	db: number;
	selection: RedisSelection;
};

type Props = {
	targets: Target[];
	connectionName: string;
	delimiter: string;
	filter: string;
	onClose: () => void;
	onDone: () => void;
};

function resultRows(targets: Target[], results: BatchDeleteRow[]) {
	return <div style={{maxHeight:"32vh", overflow:"auto"}} aria-live="polite">
		{results.map(({status, progress, error}, index) => <div key={targets[index].scope} style={{marginBottom:4}}>
			{targets.length > 1 && <Typography.Text strong>DB {targets[index].db} · {status}</Typography.Text>}
			{progress && <div>已扫描 {progress.scanned}，已删除 {progress.deleted}，重复跳过 {progress.skipped}</div>}
			{error && <Typography.Text type="danger">{error}</Typography.Text>}
		</div>)}
	</div>;
}

export default function RedisDeleteModal({targets, connectionName, delimiter, filter, onClose, onDone}: Props) {
	const {notification} = App.useApp();
	const {token} = theme.useToken();
	const [phase, setPhase] = useState<"confirm" | "running" | "stopping">("confirm");
	const [results, setResults] = useState<BatchDeleteRow[]>([]);
	const stop = useRef(false);
	const mounted = useRef(false);
	const started = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {mounted.current = false; stop.current = true;};
	}, []);
	const confirm = phase === "confirm";
	const busy = phase === "running" || phase === "stopping";
	if (!targets.length) return null;
	const multiple = targets.length > 1;
	const summary = multiple ? `${connectionName} · ${targets.length} 个 DB` : `${connectionName} · DB ${targets[0].db}`;
	const start = async () => {
		if (started.current || !mounted.current) return;
		started.current = true;
		stop.current = false;
		setPhase("running");
		const rows = await runBatchDelete(
			targets.map(({scope, db}) => ({scope, label:"DB " + db, status:"等待"})),
			index => targets[index].selection, filter,
			async (scope, body) => {
				const response = await redis.deleteTask(scope, body);
				if (response.code !== 200 || !response.result) throw new Error(response.message || "删除请求失败");
				return response.result;
			},
			() => stop.current, next => {if (mounted.current) setResults(next);}
		);
		if (!mounted.current) return;
		const failed = rows.filter(row => row.error).length;
		const stopped = rows.some(row => row.status === "已停止" || row.status === "未执行");
		const status = failed ? "error" : stopped ? "warning" : "success";
		onClose();
		notification[status]({
			placement:"topRight",
			title:failed ? "删除未完成" : stopped ? "删除已停止" : "删除完成",
			duration:failed ? 0 : 5,
			description:<Flex vertical gap={4} style={{overflowWrap:"anywhere"}}>
				<div>{summary}</div>
				{filter.trim() && <div>过滤条件　{filter}</div>}
				{multiple && <div>共删除 {rows.reduce((sum, row) => sum + (row.progress?.deleted ?? 0), 0)} 个 Key，失败 {failed} 个 DB</div>}
				{resultRows(targets, rows)}
				{failed > 0 && <div>以上为已确认的进度，请刷新检查实际结果。任务不会自动重试。</div>}
			</Flex>
		});
		if (rows.some(row => row.progress)) onDone();
	};
	const title = confirm ? "确认删除 Key" : phase === "stopping" ? "正在停止删除" : "正在删除 Key";
	const rules = (selection: RedisSelection) => [
		...selection.folders.map(item => ({selected:item.selected, name:item.path.join(delimiter) + delimiter, type:"文件夹"})),
		...selection.keys.map(item => ({selected:item.selected, name:item.key, type:"Key"}))
	];
	return <Modal open title={title} onCancel={onClose} closable={!busy} keyboard={!busy} mask={{closable:!busy}}
		footer={confirm ? <Flex justify="end" gap={8}>
			<Button onClick={onClose}>取消</Button>
			<Button danger type="primary" onClick={start}>确认删除</Button>
		</Flex> : <Button danger disabled={phase === "stopping"} onClick={() => {
			stop.current = true;
			setPhase("stopping");
		}}>{phase === "stopping" ? "正在停止…" : "停止删除"}</Button>}>
		<Flex vertical gap={12} style={{overflowWrap:"anywhere"}}>
			<Typography.Text strong>{summary}</Typography.Text>
			<Typography.Text>过滤条件　{filter.trim() || "全部"}</Typography.Text>
			{confirm ? <>
				<div style={{maxHeight:"32vh", overflow:"auto"}}>
					{targets.map(({scope, db, selection}) => <div key={scope}>
						{multiple && <Typography.Text strong>DB {db}</Typography.Text>}
						{rules(selection).map(({selected, name, type}) => <div key={type + name} style={{marginBottom:4, whiteSpace:"pre-wrap"}}>
							<Tag color={selected ? "red" : "default"}>{selected ? "删除" : "排除"}</Tag>{type}　{name}
						</div>)}
					</div>)}
				</div>
				<Alert type="warning" showIcon title="删除后无法恢复" description={targets.some(target => target.selection.folders.length)
					? "将递归扫描匹配的 Key，包括尚未加载的子项。以更具体的选择为准，本次任务中同一 DB 已删除的同名 Key 不会再次删除。"
					: "仅删除上面列出的 Key。"} />
			</> : <>
				<progress aria-label="删除进度" style={{width:"100%", height:12, accentColor:token.colorPrimary}}/>
				{phase === "stopping" && <Typography.Text>当前批次结束后停止，已删除的数据不会恢复。</Typography.Text>}
				{resultRows(targets, results)}
			</>}
		</Flex>
	</Modal>;
}
