import {useEffect, useRef, useState} from "react";
import {Alert, Button, Checkbox, Flex, Input, Modal, Spin, Typography} from "antd";
import {ReloadOutlined, SearchOutlined, StopOutlined} from "@ant-design/icons";
import {runner, type ProjectScan} from "../../http/projectRunner";
import TrustedDirectories from "./TrustedDirectories";

export default function ProjectScanner({roots, canManage, onCancel, onAdd}: {
	roots: string[];
	canManage: boolean;
	onCancel: () => void;
	onAdd: (root: string) => void;
}) {
	const activeId = useRef<string | undefined>(undefined);
	const [attempt, setAttempt] = useState(0);
	const [scan, setScan] = useState<ProjectScan>();
	const [stopped, setStopped] = useState(false);
	const [busy, setBusy] = useState<"stop" | "add">();
	const [error, setError] = useState("");
	const [managing, setManaging] = useState<"open" | "changed">();
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState<string[]>([]);

	useEffect(() => {
		let cancelled = false;
		async function start() {
			const response = await runner.startScan();
			if (cancelled) {
				if (response.success && response.result.running) void runner.stopScan(response.result.id);
				return;
			}
			if (!response.success) return setError(response.message);
			activeId.current = response.result.running ? response.result.id : undefined;
			setScan(response.result);
		}
		const timer = window.setTimeout(start, 0);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
			if (activeId.current) void runner.stopScan(activeId.current);
			activeId.current = undefined;
		};
	}, [attempt]);

	useEffect(() => {
		if (!scan?.running || busy || error) return;
		let cancelled = false;
		const timer = window.setTimeout(async () => {
			const response = await runner.scanStatus(scan.id);
			if (cancelled) return;
			if (!response.success) return setError(response.message);
			activeId.current = response.result.running ? response.result.id : undefined;
			setScan(response.result);
		}, 350);
		return () => {cancelled = true; window.clearTimeout(timer);};
	}, [scan, busy, error]);

	function restart() {
		setScan(undefined);
		setSelected([]);
		setError("");
		setStopped(false);
		setAttempt(value => value + 1);
	}

	async function stop() {
		if (!scan?.running || busy) return;
		setBusy("stop");
		const response = await runner.stopScan(scan.id);
		setBusy(undefined);
		if (!response.success) return setError(response.message);
		setError("");
		setScan(response.result);
		activeId.current = undefined;
		setStopped(true);
	}

	const added = new Set(roots);
	const keyword = query.trim().toLowerCase();
	const matches = scan?.projects.filter(path => path.toLowerCase().includes(keyword)) ?? [];
	const available = matches.filter(path => !added.has(path));
	const chosen = selected.filter(path => !added.has(path));
	const checked = new Set(chosen);
	const visibleChecked = available.filter(path => checked.has(path)).length;
	const running = scan ? scan.running : !error;

	async function add() {
		if (!scan || running || busy || !chosen.length) return;
		setBusy("add");
		const response = await runner.addProjects(scan.id, chosen);
		setBusy(undefined);
		if (response.success) onAdd(chosen[0]);
		else setError(response.message);
	}

	const status = running ? (error ? "进度更新失败" : "正在扫描") :
		!scan ? "扫描失败" : stopped ? "已停止" : "扫描完成";

	return <Modal open title="扫描项目" width={720} okText="确认添加" cancelText="取消" onOk={add}
		onCancel={onCancel} mask={{closable: false}} closable={!busy} keyboard={!busy}
		cancelButtonProps={{disabled: !!busy}} confirmLoading={busy === "add"}
		okButtonProps={{disabled: running || !!busy || !chosen.length}}>
		<Flex vertical gap={12} style={{marginTop: 16}}>
			<Flex justify="space-between" align="center" gap={8} wrap>
				<Flex align="center" gap={8} wrap role="status">
					{running && !error && <Spin size="small" />}
					<Typography.Text strong>{status}</Typography.Text>
					{scan && <Typography.Text type="secondary">
						{scan.directoryCount} 个信任目录 · 已检查 {scan.visited} 个目录 · 发现 {scan.projects.length} 个项目
					</Typography.Text>}
				</Flex>
				{running && !error ? <Button disabled={!scan} loading={busy === "stop"} icon={<StopOutlined />} onClick={stop}>停止扫描</Button> :
					<Button disabled={!!busy} icon={<ReloadOutlined />} onClick={restart}>重新扫描</Button>}
			</Flex>
			{error && <Alert type="error" showIcon title={error} />}
			{!!scan?.skipped && <Alert type="warning" showIcon title={`已跳过 ${scan.skipped} 个目录`} />}
			{scan && !scan.directoryCount ? <Alert showIcon type="info"
				title={canManage ? "尚未添加信任目录。" : "暂无信任目录，请联系管理员添加。"}
				action={canManage && <Button onClick={() => setManaging("open")}>管理信任目录</Button>} /> :
				scan && <>
					<Input allowClear prefix={<SearchOutlined />} aria-label="搜索项目" placeholder="搜索项目名称或路径"
						value={query} disabled={!!busy} onChange={event => setQuery(event.target.value)} />
					<Flex justify="space-between">
						<Checkbox disabled={!!busy || !available.length} checked={!!available.length && visibleChecked === available.length}
							indeterminate={visibleChecked > 0 && visibleChecked < available.length}
							onChange={event => {
								const next = new Set(chosen);
								for (const path of available) {
									if (event.target.checked) next.add(path);
									else next.delete(path);
								}
								setSelected([...next]);
							}}>{keyword ? "全选搜索结果" : "全选"}</Checkbox>
						<Typography.Text type="secondary">已选 {chosen.length} 个项目</Typography.Text>
					</Flex>
					<Flex vertical gap={8} style={{maxHeight: "40vh", overflowY: "auto", overflowWrap: "anywhere"}}>
						{matches.map(path => <Checkbox key={path} disabled={!!busy || added.has(path)} checked={checked.has(path)}
							onChange={event => setSelected(event.target.checked ? [...chosen, path] : chosen.filter(item => item !== path))}>
							{path}{added.has(path) && "（已添加）"}
						</Checkbox>)}
						{!matches.length && !running && <Typography.Text type="secondary">
							{keyword ? "没有匹配的项目。" : "未发现 Maven 项目。"}
						</Typography.Text>}
					</Flex>
				</>}
			{canManage && managing && <TrustedDirectories onChange={() => setManaging("changed")} onCancel={() => {
				setManaging(undefined);
				if (managing === "changed") restart();
			}} />}
		</Flex>
	</Modal>;
}
