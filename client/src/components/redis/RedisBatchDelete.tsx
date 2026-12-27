import {useEffect, useRef, useState} from "react";
import {Alert, App, Button, Flex, Input, Modal, Select, Typography} from "antd";
import redis from "../../http/redis.ts";
import {resolveDelimiter} from "../../utils/redisKeyTree.ts";
import {buildDbSelectOptions} from "../../utils/redisOverview.ts";
import type {RedisSelection} from "../../utils/redisSelection.ts";
import {RedisDbPicker} from "./RedisDbPicker.tsx";
import {parseDeleteLines, runBatchDelete, type BatchDeleteRow} from "./redisBatchDelete.ts";

type Props = {
	connections: RedisTool.Connection[];
	defaultConnectionId?: string;
	selection: RedisSelection;
	delimiter: string;
	filter: string;
	onClose: () => void;
	onReady: (ready:boolean) => void;
	multiSource: boolean;
	onDone: (scopes: string[]) => void;
};

function TargetDb({connection, value, onChange}: {
	connection: RedisTool.Connection;
	value: number[];
	onChange: (dbs: number[]) => void;
}) {
	const [overview, setOverview] = useState<RedisTool.Overview | null>();
	useEffect(() => {
		let active = true;
		redis.getOverview(connection.id).then(res => {
			if (active) setOverview(res.code === 200 && res.result ? res.result : null);
		}).catch(() => {if (active) setOverview(null);});
		return () => {active = false;};
	}, [connection.id]);
	const options = buildDbSelectOptions(overview ?? {
		databases: null, keyspace: [], keyspaceAvailable: false
	}, 0);
	return <Flex gap={12} align="center" wrap>
		<Typography.Text strong style={{minWidth:120}}>{connection.name}</Typography.Text>
		<RedisDbPicker options={options} value={value} onChange={onChange} disabled={!overview}/>
		<Typography.Text type="secondary">{value.length ? "DB " + value.join(", ") : "请选择 DB"}</Typography.Text>
		{overview && !overview.databases && <Typography.Text type="warning">未获取到 DB 总数，全选仅覆盖已列出的 DB</Typography.Text>}
		{overview === null && <Typography.Text type="warning">无法获取库列表，仅可使用默认 DB 0</Typography.Text>}
	</Flex>;
}

function Report({rows}: {rows: BatchDeleteRow[]}) {
	return <div style={{maxHeight:"40vh", overflowY:"auto", overflowWrap:"anywhere"}}>
		{rows.map(({scope, label, status, progress, error}) => <div key={scope}>
			<Typography.Text type={error ? "danger" : undefined}>{label} · {status}</Typography.Text>
			{progress && <div>扫描 {progress.scanned}，删除 {progress.deleted}，重复跳过 {progress.skipped}</div>}
			{error && <Typography.Text type="danger">{error}</Typography.Text>}
		</div>)}
	</div>;
}

export default function RedisBatchDelete({connections, defaultConnectionId, selection, delimiter, filter, onClose, onDone, onReady, multiSource}: Props) {
	const {message, notification} = App.useApp();
	const [targets, setTargets] = useState<Record<string, number[]>>(() =>
		defaultConnectionId ? {[defaultConnectionId]: [0]} : {});
	const [keys, setKeys] = useState("");
	const [prefixes, setPrefixes] = useState("");
	const [imported, setImported] = useState(false);
	const [plan, setPlan] = useState<{rows: BatchDeleteRow[]; rules: RedisSelection; filter: string}>();
	const [progress, setProgress] = useState<BatchDeleteRow[]>();
	const [stopping, setStopping] = useState(false);
	const stop = useRef(false);
	const started = useRef(false);
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {mounted.current = false; stop.current = true;};
	}, []);
	const selected = connections.filter(conn => targets[conn.id]);
	const ready = selected.length > 0 && selected.every(conn => targets[conn.id].length > 0);
	useEffect(() => {onReady(ready);}, [ready, onReady]);
	const sep = resolveDelimiter(delimiter);
	const count = selection.folders.filter(r => r.selected).length + selection.keys.filter(r => r.selected).length;
	const prepare = () => {
		if (!selected.length || selected.some(conn => !targets[conn.id].length)) {
			message.warning("请为每个目标连接至少选择一个 DB");
			return;
		}
		const manualKeys = parseDeleteLines(keys);
		const raw = new Set(parseDeleteLines(prefixes));
		const exact = new Map(manualKeys.map(key => [key, true]));
		let folders: RedisSelection["folders"] = [];
		if (imported) {
			for (const item of selection.keys) exact.set(item.key, item.selected);
			if (selection.folders.some(item => !item.selected)) {
				if (selected.some(conn => resolveDelimiter(conn.keyDelimiter) !== sep)) {
					message.warning("含排除文件夹时，目标连接的分隔符必须与来源一致");
					return;
				}
				folders = selection.folders;
			} else {
				for (const item of selection.folders) raw.add(item.path.join(sep) + sep);
			}
		}
		if (!raw.size && !folders.length && ![...exact.values()].includes(true)) {
			message.warning("请输入精确 Key、前缀或导入树勾选");
			return;
		}
		const rows = selected.flatMap(conn => targets[conn.id].map((db): BatchDeleteRow => ({
			scope: conn.id + "::db:" + db, label: conn.name + " · DB " + db, status: "等待"
		})));
		const rules = {folders, prefixes:[...raw], keys:[...exact].map(([key, selected]) => ({key, selected}))};
		setPlan({rows, rules, filter: imported ? filter : ""});
	};
	const start = async () => {
		if (!plan || started.current) return;
		started.current = true;
		stop.current = false;
		setProgress(plan.rows);
		const rows = await runBatchDelete(plan.rows, plan.rules, plan.filter, async (scope, body) => {
			const response = await redis.deleteTask(scope, body);
			if (response.code !== 200 || !response.result) throw new Error(response.message || "删除请求失败");
			return response.result;
		}, () => stop.current, next => {if (mounted.current) setProgress(next);});
		if (!mounted.current) return;
		const failed = rows.some(row => row.status === "失败");
		const stopped = rows.some(row => row.status === "已停止" || row.status === "未执行");
		const deleted = rows.reduce((sum, row) => sum + (row.progress?.deleted ?? 0), 0);
		onClose();
		notification[failed ? "error" : stopped ? "warning" : "success"]({
			placement: "topRight",
			title: (failed ? "批量删除未完成" : stopped ? "批量删除已停止" : "批量删除完成") + " · 已删除 " + deleted,
			duration: failed || stopped || rows.length > 3 ? 0 : 6,
			description: <><Report rows={rows}/>{failed && "仅显示已确认的进度，请刷新核对失败的 DB。"}</>
		});
		onDone(rows.filter(row => row.progress).map(row => row.scope));
	};
	return <form id="redis-batch-delete" onSubmit={event => {event.preventDefault(); prepare();}}>
		<Flex vertical gap={12}>
			<Typography.Text strong>目标连接与 DB</Typography.Text>
			<Select mode="multiple" placeholder="选择连接" value={selected.map(conn => conn.id)}
				options={connections.map(conn => ({value:conn.id, label:conn.name}))}
				onChange={(ids: string[]) => setTargets(prev => Object.fromEntries(ids.map(id => [id, prev[id] ?? [0]])))}/>
			{selected.map(conn => <TargetDb key={conn.id} connection={conn} value={targets[conn.id]}
				onChange={dbs => setTargets(prev => ({...prev, [conn.id]:dbs}))}/>)}
			<Typography.Text strong>精确 Key</Typography.Text>
			<Input.TextArea value={keys} onChange={event => setKeys(event.target.value)} rows={4}
				placeholder="每行一个，只删除完全相同的 Key"/>
			<Typography.Text strong>按前缀扫描删除</Typography.Text>
			<Input.TextArea value={prefixes} onChange={event => setPrefixes(event.target.value)} rows={4}
				placeholder="每行一个，原样匹配开头，例如 user:。不自动补分隔符，* 和 ? 按普通字符处理"/>
			<Flex align="center" gap={12} wrap>
				<Button disabled={!count} onClick={() => setImported(!imported)}>
					{imported ? "移除树勾选" : "导入当前树勾选"}（{count}）
				</Button>
				{multiSource && <Typography.Text type="secondary">跨库勾选请直接在 Keys 栏删除。导入仅支持单个来源 DB。</Typography.Text>}
				{imported && <Typography.Text>已包含文件夹及 Key 的选择与排除规则。所有输入均应用过滤条件「{filter || "全部"}」。</Typography.Text>}
			</Flex>
		</Flex>
		{plan && <Modal open title={progress ? "批量删除进度" : "确认批量删除"} closable={!progress}
			keyboard={!progress} mask={{closable:!progress}} onCancel={() => setPlan(undefined)}
			footer={progress ? <Button danger disabled={stopping} onClick={() => {stop.current = true; setStopping(true);}}>
				{stopping ? "正在停止…" : "停止删除"}
			</Button> : <Flex gap={8} justify="end">
				<Button onClick={() => setPlan(undefined)}>取消</Button>
				<Button danger type="primary" onClick={start}>确认删除</Button>
			</Flex>}>
			{progress ? <Flex vertical gap={8}>
				<progress style={{width:"100%"}} max={progress.length}
					value={progress.filter(row => row.status !== "等待" && row.status !== "删除中").length}/>
				<Report rows={progress}/>
				{stopping && "当前批次结束后停止，已删除的数据无法恢复。"}
			</Flex> : <Flex vertical gap={12}>
				<div style={{maxHeight:"20vh", overflow:"auto"}}>{plan.rows.length} 个目标 DB：{plan.rows.map(row => row.label).join("、")}</div>
				<div>过滤条件　{plan.filter || "全部"}</div>
				<div style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere", maxHeight:"32vh", overflowY:"auto"}}>
					{plan.rules.keys.map(row => <div key={"key:" + row.key}>{row.selected ? "删除" : "排除"} Key　{JSON.stringify(row.key)}</div>)}
					{plan.rules.folders.map(row => <div key={row.path.join(sep)}>{row.selected ? "删除" : "排除"}文件夹　{JSON.stringify(row.path.join(sep) + sep)}</div>)}
					{plan.rules.prefixes?.map(prefix => <div key={"prefix:" + prefix}>删除前缀　{JSON.stringify(prefix)}</div>)}
				</div>
				<Alert showIcon type="warning" title="所有目标均使用上述范围，删除后无法恢复"
					description="前缀和文件夹会扫描尚未加载的 Key。精确 Key 规则优先，其次是文件夹，最后是前缀。单个 DB 失败后继续其他 DB。"/>
			</Flex>}
		</Modal>}
	</form>;
}
