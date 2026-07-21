import {useEffect, useMemo, useRef, useState} from "react";
import {Link} from "react-router-dom";
import {
	Alert,
	Button,
	Card,
	Checkbox,
	Flex,
	Form,
	Input,
	InputNumber,
	Progress,
	Select,
	Space,
	Steps,
	Table,
	Tabs,
	Tag,
	Typography,
	message
} from "antd";
import type {ColumnsType, TableProps} from "antd/es/table";
import {
	ArrowLeftOutlined,
	CopyOutlined,
	DownloadOutlined,
	StopOutlined
} from "@ant-design/icons";
import dbMigrate, {
	type MigrateJobPublic,
	type MigrateLogEntry,
	type MysqlConnectionConfig,
	type SourceObjects,
	type TableInfo,
	type TableSelection
} from "../http/dbMigrate.ts";

const {Title, Text, Paragraph} = Typography;

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

const LOG_LEVEL_OPTIONS = [
	{value: "info", label: "info"},
	{value: "success", label: "success"},
	{value: "skip", label: "skip"},
	{value: "warn", label: "warn"},
	{value: "error", label: "error"}
] as const;

function formatLogLine(l: MigrateLogEntry): string {
	const time = new Date(l.ts).toLocaleTimeString();
	return `[${time}] [${l.level}] ${l.message}`;
}

const emptyConn = (): MysqlConnectionConfig => ({
	host: "127.0.0.1",
	port: 3306,
	user: "root",
	password: "",
	database: ""
});

function formatBytes(n: number) {
	if (n < 1024) return `${n} B`;
	if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
	return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

type TableSortField = "name" | "engine" | "tableRows" | "dataLength" | "indexLength";
type TableSortOrder = "ascend" | "descend";

function compareTables(a: TableInfo, b: TableInfo, field: TableSortField): number {
	switch (field) {
		case "name":
			return a.name.localeCompare(b.name);
		case "engine":
			return (a.engine || "").localeCompare(b.engine || "");
		case "tableRows":
			return Number(a.tableRows) - Number(b.tableRows);
		case "dataLength":
			return Number(a.dataLength) - Number(b.dataLength);
		case "indexLength":
			return Number(a.indexLength) - Number(b.indexLength);
	}
}

function normalizeConn(c: MysqlConnectionConfig): MysqlConnectionConfig {
	return {
		host: c.host.trim(),
		port: c.port ?? 3306,
		user: c.user.trim(),
		password: c.password,
		database: c.database.trim()
	};
}

function connValid(c: MysqlConnectionConfig): boolean {
	const n = normalizeConn(c);
	return Boolean(n.host && n.user && n.database && n.port && n.port > 0);
}

type ConnSide = "source" | "target";

function ConnectionFormCard({
	title,
	value,
	onChange,
	tested,
	testing,
	onTest
}: {
	title: string;
	value: MysqlConnectionConfig;
	onChange: (next: MysqlConnectionConfig) => void;
	tested: boolean;
	testing: boolean;
	onTest: () => void;
}) {
	return (
		<Card
			title={
				<Flex align="center" gap="small">
					<span>{title}</span>
					{tested ? <Tag color="success">已测通</Tag> : <Tag>未测试</Tag>}
				</Flex>
			}
			style={{flex: 1, minWidth: 280}}
		>
			<Form layout="vertical" size="middle">
				<Form.Item label="主机" required>
					<Input
						value={value.host}
						onChange={(e) => onChange({...value, host: e.target.value})}
						placeholder="127.0.0.1"
					/>
				</Form.Item>
				<Form.Item label="端口" required>
					<InputNumber
						style={{width: "100%"}}
						min={1}
						max={65535}
						value={value.port}
						onChange={(port) => onChange({...value, port: port ?? 3306})}
					/>
				</Form.Item>
				<Form.Item label="用户" required>
					<Input
						value={value.user}
						onChange={(e) => onChange({...value, user: e.target.value})}
						placeholder="root"
					/>
				</Form.Item>
				<Form.Item label="密码">
					<Input.Password
						value={value.password}
						onChange={(e) => onChange({...value, password: e.target.value})}
						placeholder="密码"
					/>
				</Form.Item>
				<Form.Item label="数据库" required>
					<Input
						value={value.database}
						onChange={(e) => onChange({...value, database: e.target.value})}
						placeholder="database"
					/>
				</Form.Item>
				<Button type="primary" loading={testing} onClick={onTest} block>
					测试连接
				</Button>
			</Form>
		</Card>
	);
}

export default function DbMigratePage() {
	const [current, setCurrent] = useState(0);

	const [source, setSource] = useState<MysqlConnectionConfig>(emptyConn);
	const [target, setTarget] = useState<MysqlConnectionConfig>(emptyConn);
	const [sourceTested, setSourceTested] = useState(false);
	const [targetTested, setTargetTested] = useState(false);
	const [testingSide, setTestingSide] = useState<ConnSide | null>(null);

	const [objects, setObjects] = useState<SourceObjects | null>(null);
	const [objectsLoading, setObjectsLoading] = useState(false);
	const [tableFilter, setTableFilter] = useState("");
	const [tableSortField, setTableSortField] = useState<TableSortField | null>(null);
	const [tableSortOrder, setTableSortOrder] = useState<TableSortOrder | null>(null);
	const [tableSel, setTableSel] = useState<Record<string, TableSelection>>({});
	const [views, setViews] = useState<string[]>([]);
	const [procedures, setProcedures] = useState<string[]>([]);
	const [functions, setFunctions] = useState<string[]>([]);
	const [triggers, setTriggers] = useState<string[]>([]);
	const [events, setEvents] = useState<string[]>([]);

	const [autoSchemaTables, setAutoSchemaTables] = useState<string[]>([]);
	const [creating, setCreating] = useState(false);

	const [jobId, setJobId] = useState<string | null>(null);
	const [job, setJob] = useState<MigrateJobPublic | null>(null);
	const [logs, setLogs] = useState<MigrateLogEntry[]>([]);
	const [logLevelFilter, setLogLevelFilter] = useState<string[]>([]);
	const [logSearch, setLogSearch] = useState("");
	const [cancelling, setCancelling] = useState(false);
	const lastLogIndexRef = useRef(-1);
	const logBoxRef = useRef<HTMLDivElement>(null);
	const loadObjectsGenRef = useRef(0);

	const updateSource = (next: MysqlConnectionConfig) => {
		setSource(next);
		setSourceTested(false);
	};
	const updateTarget = (next: MysqlConnectionConfig) => {
		setTarget(next);
		setTargetTested(false);
	};

	const handleTest = async (side: ConnSide) => {
		const conn = side === "source" ? source : target;
		if (!connValid(conn)) {
			message.warning("请填写完整的连接信息（主机、端口、用户、数据库）");
			return;
		}
		setTestingSide(side);
		try {
			const res = await dbMigrate.testConnection(normalizeConn(conn));
			if (res.code === 200 && res.result) {
				message.success(`${side === "source" ? "源" : "目标"}连接成功：${res.result.version}`);
				if (side === "source") setSourceTested(true);
				else setTargetTested(true);
			} else {
				message.error(res.message || "连接失败");
			}
		} catch {
			message.error("请求失败");
		} finally {
			setTestingSide(null);
		}
	};

	const loadObjects = async () => {
		const gen = ++loadObjectsGenRef.current;
		setObjectsLoading(true);
		try {
			const res = await dbMigrate.listObjects(normalizeConn(source));
			if (gen !== loadObjectsGenRef.current) return;
			if (res.code === 200 && res.result) {
				setObjects(res.result);
				setTableSel((prev) => {
					const next: Record<string, TableSelection> = {};
					for (const t of res.result!.tables) {
						next[t.name] = prev[t.name] ?? {
							name: t.name,
							migrateSchema: false,
							migrateData: false
						};
					}
					return next;
				});
			} else {
				message.error(res.message || "获取对象列表失败");
			}
		} catch {
			if (gen !== loadObjectsGenRef.current) return;
			message.error("请求失败");
		} finally {
			if (gen === loadObjectsGenRef.current) {
				setObjectsLoading(false);
			}
		}
	};

	useEffect(() => {
		if (current !== 1) return;
		void loadObjects();
		return () => {
			loadObjectsGenRef.current++;
		};
		// Reload objects whenever the user enters step 1
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [current]);

	const filteredTables = useMemo(() => {
		const list = objects?.tables ?? [];
		const q = tableFilter.trim().toLowerCase();
		if (!q) return list;
		return list.filter((t) => t.name.toLowerCase().includes(q));
	}, [objects, tableFilter]);

	const displayedTables = useMemo(() => {
		if (!tableSortField || !tableSortOrder) return filteredTables;
		const dir = tableSortOrder === "ascend" ? 1 : -1;
		return [...filteredTables].sort(
			(a, b) => compareTables(a, b, tableSortField) * dir
		);
	}, [filteredTables, tableSortField, tableSortOrder]);

	const onTableChange: TableProps<TableInfo>["onChange"] = (_pagination, _filters, sorter) => {
		const s = Array.isArray(sorter) ? sorter[0] : sorter;
		const key = (s?.columnKey ?? s?.field) as TableSortField | undefined;
		const order = (s?.order ?? null) as TableSortOrder | null;
		if (!key || !order) {
			setTableSortField(null);
			setTableSortOrder(null);
			return;
		}
		setTableSortField(key);
		setTableSortOrder(order);
	};

	const setAllSchema = (checked: boolean) => {
		setTableSel((prev) => {
			const next = {...prev};
			for (const t of filteredTables) {
				next[t.name] = {...(next[t.name] ?? {name: t.name, migrateSchema: false, migrateData: false}), migrateSchema: checked};
			}
			return next;
		});
	};

	const setAllData = (checked: boolean) => {
		setTableSel((prev) => {
			const next = {...prev};
			for (const t of filteredTables) {
				next[t.name] = {...(next[t.name] ?? {name: t.name, migrateSchema: false, migrateData: false}), migrateData: checked};
			}
			return next;
		});
	};

	const clearTableSel = () => {
		setTableSel((prev) => {
			const next = {...prev};
			for (const t of filteredTables) {
				next[t.name] = {name: t.name, migrateSchema: false, migrateData: false};
			}
			return next;
		});
	};

	const selectedTables = useMemo(
		() => Object.values(tableSel).filter((t) => t.migrateSchema || t.migrateData),
		[tableSel]
	);

	const selectionCounts = useMemo(
		() => ({
			schema: selectedTables.filter((t) => t.migrateSchema).length,
			data: selectedTables.filter((t) => t.migrateData).length,
			views: views.length,
			procedures: procedures.length,
			functions: functions.length,
			triggers: triggers.length,
			events: events.length
		}),
		[selectedTables, views, procedures, functions, triggers, events]
	);

	const hasAnySelection =
		selectionCounts.schema +
			selectionCounts.data +
			selectionCounts.views +
			selectionCounts.procedures +
			selectionCounts.functions +
			selectionCounts.triggers +
			selectionCounts.events >
		0;

	const tableColumns: ColumnsType<TableInfo> = useMemo(
		() => [
			{
				title: "表名",
				dataIndex: "name",
				key: "name",
				ellipsis: true,
				sorter: true,
				sortOrder: tableSortField === "name" ? tableSortOrder : null,
				sortDirections: ["ascend", "descend"]
			},
			{
				title: "引擎",
				dataIndex: "engine",
				key: "engine",
				width: 90,
				render: (v: string | null) => v || "-",
				sorter: true,
				sortOrder: tableSortField === "engine" ? tableSortOrder : null,
				sortDirections: ["ascend", "descend"]
			},
			{
				title: "行数",
				dataIndex: "tableRows",
				key: "tableRows",
				width: 90,
				align: "right",
				render: (v: number) => Number(v).toLocaleString(),
				sorter: true,
				sortOrder: tableSortField === "tableRows" ? tableSortOrder : null,
				sortDirections: ["ascend", "descend"]
			},
			{
				title: "数据大小",
				dataIndex: "dataLength",
				key: "dataLength",
				width: 110,
				align: "right",
				render: (v: number) => formatBytes(Number(v)),
				sorter: true,
				sortOrder: tableSortField === "dataLength" ? tableSortOrder : null,
				sortDirections: ["ascend", "descend"]
			},
			{
				title: "索引大小",
				dataIndex: "indexLength",
				key: "indexLength",
				width: 110,
				align: "right",
				render: (v: number) => formatBytes(Number(v)),
				sorter: true,
				sortOrder: tableSortField === "indexLength" ? tableSortOrder : null,
				sortDirections: ["ascend", "descend"]
			},
			{
				title: "迁结构",
				key: "migrateSchema",
				width: 80,
				align: "center",
				render: (_, row) => (
					<Checkbox
						checked={tableSel[row.name]?.migrateSchema ?? false}
						onChange={(e) =>
							setTableSel((prev) => ({
								...prev,
								[row.name]: {
									name: row.name,
									migrateSchema: e.target.checked,
									migrateData: prev[row.name]?.migrateData ?? false
								}
							}))
						}
					/>
				)
			},
			{
				title: "迁数据",
				key: "migrateData",
				width: 80,
				align: "center",
				render: (_, row) => (
					<Checkbox
						checked={tableSel[row.name]?.migrateData ?? false}
						onChange={(e) =>
							setTableSel((prev) => ({
								...prev,
								[row.name]: {
									name: row.name,
									migrateSchema: prev[row.name]?.migrateSchema ?? false,
									migrateData: e.target.checked
								}
							}))
						}
					/>
				)
			}
		],
		[tableSel, tableSortField, tableSortOrder]
	);

	const handleStart = async () => {
		if (!hasAnySelection) {
			message.warning("请至少选择一项迁移对象");
			return;
		}
		setCreating(true);
		try {
			const selection = {
				tables: selectedTables,
				views,
				procedures,
				functions,
				triggers,
				events
			};
			const res = await dbMigrate.createJob(
				normalizeConn(source),
				normalizeConn(target),
				selection
			);
			if (res.code === 200 && res.result) {
				setJobId(res.result.jobId);
				setAutoSchemaTables(res.result.autoSchemaTables ?? []);
				setLogs([]);
				setLogLevelFilter([]);
				setLogSearch("");
				setJob(null);
				lastLogIndexRef.current = -1;
				setCurrent(3);
				message.success("迁移任务已创建");
			} else {
				message.error(res.message || "创建任务失败");
			}
		} catch {
			message.error("请求失败");
		} finally {
			setCreating(false);
		}
	};

	useEffect(() => {
		if (current !== 3 || !jobId) return;
		let stopped = false;

		const poll = async () => {
			if (stopped) return;
			try {
				const after = lastLogIndexRef.current >= 0 ? lastLogIndexRef.current : undefined;
				const res = await dbMigrate.getJob(jobId, after);
				if (res.code !== 200 || !res.result) return;
				const next = res.result;
				setJob(next);
				if (next.logs?.length) {
					setLogs((prev) => {
						const seen = new Set(prev.map((l) => l.index));
						const merged = [...prev];
						for (const entry of next.logs) {
							if (!seen.has(entry.index)) merged.push(entry);
						}
						merged.sort((a, b) => a.index - b.index);
						if (merged.length) {
							lastLogIndexRef.current = merged[merged.length - 1].index;
						}
						return merged;
					});
				}
				if (TERMINAL_STATUSES.has(next.status)) {
					stopped = true;
				}
			} catch {
				// ignore transient poll errors
			}
		};

		void poll();
		const timer = window.setInterval(() => {
			if (!stopped) void poll();
			else window.clearInterval(timer);
		}, 1000);

		return () => {
			stopped = true;
			window.clearInterval(timer);
		};
	}, [current, jobId]);

	useEffect(() => {
		const el = logBoxRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [logs, logLevelFilter, logSearch]);

	const handleCancel = async () => {
		if (!jobId) return;
		setCancelling(true);
		try {
			const res = await dbMigrate.cancelJob(jobId);
			if (res.code === 200) {
				message.info("已请求取消");
			} else {
				message.error(res.message || "取消失败");
			}
		} catch {
			message.error("请求失败");
		} finally {
			setCancelling(false);
		}
	};

	const filteredLogs = useMemo(() => {
		const q = logSearch.trim().toLowerCase();
		return logs.filter((l) => {
			if (logLevelFilter.length > 0 && !logLevelFilter.includes(l.level)) {
				return false;
			}
			if (!q) return true;
			return formatLogLine(l).toLowerCase().includes(q);
		});
	}, [logs, logLevelFilter, logSearch]);

	const logText = useMemo(
		() => filteredLogs.map(formatLogLine).join("\n"),
		[filteredLogs]
	);

	const hasLogFilter = logLevelFilter.length > 0 || logSearch.trim().length > 0;

	const handleCopyLogs = async () => {
		if (!logs.length) {
			message.warning("暂无日志");
			return;
		}
		if (hasLogFilter && !filteredLogs.length) {
			message.warning("当前筛选无匹配日志");
			return;
		}
		try {
			await navigator.clipboard.writeText(logText);
			message.success(hasLogFilter ? "已复制筛选后的日志" : "已复制日志");
		} catch {
			message.error("复制失败");
		}
	};

	const handleDownloadLogs = () => {
		if (!logs.length) {
			message.warning("暂无日志");
			return;
		}
		if (hasLogFilter && !filteredLogs.length) {
			message.warning("当前筛选无匹配日志");
			return;
		}
		const blob = new Blob([logText], {type: "text/plain;charset=utf-8"});
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `db-migrate-${jobId ?? "logs"}.txt`;
		a.click();
		URL.revokeObjectURL(url);
	};

	const progressPercent =
		job && job.progress.total > 0
			? Math.min(100, Math.round((job.progress.done / job.progress.total) * 100))
			: job && TERMINAL_STATUSES.has(job.status)
				? 100
				: 0;

	const statusColor = (status?: string) => {
		switch (status) {
			case "completed":
				return "success";
			case "failed":
				return "error";
			case "cancelled":
				return "warning";
			case "running":
				return "processing";
			default:
				return "default";
		}
	};

	const statusLabel = (status?: string) => {
		switch (status) {
			case "pending":
				return "等待中";
			case "running":
				return "运行中";
			case "completed":
				return "已完成";
			case "failed":
				return "失败";
			case "cancelled":
				return "已取消";
			default:
				return status || "-";
		}
	};

	const objectTab = (
		items: {name: string; label?: string}[],
		selected: string[],
		onChange: (v: string[]) => void,
		emptyText: string
	) => {
		if (!items.length) {
			return <Text type="secondary">{emptyText}</Text>;
		}
		return (
			<Checkbox.Group
				style={{width: "100%"}}
				value={selected}
				onChange={(vals) => onChange(vals as string[])}
			>
				<Flex vertical gap={4} style={{maxHeight: 220, overflow: "auto"}}>
					{items.map((item) => (
						<Checkbox key={item.name} value={item.name}>
							{item.label ?? item.name}
						</Checkbox>
					))}
				</Flex>
			</Checkbox.Group>
		);
	};

	return (
		<div className="page-container" style={{maxWidth: 1100}}>
			<Flex vertical gap="large" style={{flex: 1, minHeight: 0}}>
				<Flex align="center" gap="middle">
					<Link to="/">
						<Button icon={<ArrowLeftOutlined />}>返回</Button>
					</Link>
					<Title level={4} style={{margin: 0}}>
						数据库迁移
					</Title>
				</Flex>

				<Steps
					current={current}
					items={[
						{title: "连接"},
						{title: "选择对象"},
						{title: "确认"},
						{title: "进度"}
					]}
				/>

				{current === 0 && (
					<Flex vertical gap="middle">
						<Flex gap="middle" wrap="wrap">
							<ConnectionFormCard
								title="源库"
								value={source}
								onChange={updateSource}
								tested={sourceTested}
								testing={testingSide === "source"}
								onTest={() => void handleTest("source")}
							/>
							<ConnectionFormCard
								title="目标库"
								value={target}
								onChange={updateTarget}
								tested={targetTested}
								testing={testingSide === "target"}
								onTest={() => void handleTest("target")}
							/>
						</Flex>
						<Flex justify="flex-end" gap="small">
							<Button
								type="primary"
								disabled={!sourceTested || !targetTested}
								onClick={() => setCurrent(1)}
							>
								下一步
							</Button>
						</Flex>
					</Flex>
				)}

				{current === 1 && (
					<Flex vertical gap="middle" style={{flex: 1, minHeight: 0}}>
						<Flex wrap="wrap" gap="small" align="center">
							<Input
								allowClear
								placeholder="过滤表名"
								value={tableFilter}
								onChange={(e) => setTableFilter(e.target.value)}
								style={{maxWidth: 260}}
							/>
							<Button onClick={() => setAllSchema(true)}>全选结构</Button>
							<Button onClick={() => setAllData(true)}>全选数据</Button>
							<Button onClick={clearTableSel}>清空</Button>
							<Button loading={objectsLoading} onClick={() => void loadObjects()}>
								刷新
							</Button>
						</Flex>

						<Table<TableInfo>
							size="small"
							rowKey="name"
							loading={objectsLoading}
							columns={tableColumns}
							dataSource={displayedTables}
							onChange={onTableChange}
							pagination={{pageSize: 10, showSizeChanger: true}}
							scroll={{x: 720}}
						/>

						<Tabs
							items={[
								{
									key: "views",
									label: `视图 (${views.length}/${objects?.views.length ?? 0})`,
									children: objectTab(
										objects?.views ?? [],
										views,
										setViews,
										"无视图"
									)
								},
								{
									key: "procedures",
									label: `存储过程 (${procedures.length}/${objects?.procedures.length ?? 0})`,
									children: objectTab(
										objects?.procedures ?? [],
										procedures,
										setProcedures,
										"无存储过程"
									)
								},
								{
									key: "functions",
									label: `函数 (${functions.length}/${objects?.functions.length ?? 0})`,
									children: objectTab(
										objects?.functions ?? [],
										functions,
										setFunctions,
										"无函数"
									)
								},
								{
									key: "triggers",
									label: `触发器 (${triggers.length}/${objects?.triggers.length ?? 0})`,
									children: objectTab(
										(objects?.triggers ?? []).map((t) => ({
											name: t.name,
											label: `${t.name} @ ${t.tableName}`
										})),
										triggers,
										setTriggers,
										"无触发器"
									)
								},
								{
									key: "events",
									label: `事件 (${events.length}/${objects?.events.length ?? 0})`,
									children: objectTab(
										objects?.events ?? [],
										events,
										setEvents,
										"无事件"
									)
								}
							]}
						/>

						<Flex justify="space-between">
							<Button onClick={() => setCurrent(0)}>上一步</Button>
							<Button
								type="primary"
								disabled={objectsLoading || !objects || !hasAnySelection}
								onClick={() => setCurrent(2)}
							>
								下一步
							</Button>
						</Flex>
					</Flex>
				)}

				{current === 2 && (
					<Flex vertical gap="middle">
						<Card title="迁移摘要">
							<Flex vertical gap="small">
								<Text>
									源库：{source.host}:{source.port}/{source.database}
								</Text>
								<Text>
									目标库：{target.host}:{target.port}/{target.database}
								</Text>
								<Space wrap>
									<Tag>迁结构表 {selectionCounts.schema}</Tag>
									<Tag>迁数据表 {selectionCounts.data}</Tag>
									<Tag>视图 {selectionCounts.views}</Tag>
									<Tag>存储过程 {selectionCounts.procedures}</Tag>
									<Tag>函数 {selectionCounts.functions}</Tag>
									<Tag>触发器 {selectionCounts.triggers}</Tag>
									<Tag>事件 {selectionCounts.events}</Tag>
								</Space>
								{!hasAnySelection && (
									<Alert type="warning" showIcon message="尚未选择任何迁移对象" />
								)}
								<Paragraph type="secondary" style={{marginBottom: 0}}>
									若仅勾选迁数据而目标库缺少表结构，服务端会自动补上对应表的结构迁移，提交后会提示具体表名。
								</Paragraph>
							</Flex>
						</Card>
						<Flex justify="space-between">
							<Button onClick={() => setCurrent(1)}>上一步</Button>
							<Button
								type="primary"
								loading={creating}
								disabled={!hasAnySelection}
								onClick={() => void handleStart()}
							>
								开始迁移
							</Button>
						</Flex>
					</Flex>
				)}

				{current === 3 && (
					<Flex vertical gap="middle" style={{flex: 1, minHeight: 0}}>
						{autoSchemaTables.length > 0 && (
							<Alert
								type="info"
								showIcon
								message="已自动补上表结构迁移"
								description={autoSchemaTables.join(", ")}
							/>
						)}

						<Card size="small">
							<Flex vertical gap="small">
								<Flex align="center" gap="small" wrap="wrap">
									<Text>任务：</Text>
									<Text code>{jobId}</Text>
									<Tag color={statusColor(job?.status)}>{statusLabel(job?.status)}</Tag>
									{job?.phase && <Tag>{job.phase}</Tag>}
								</Flex>
								<Progress
									percent={progressPercent}
									status={
										job?.status === "failed"
											? "exception"
											: job?.status === "completed"
												? "success"
												: job?.status === "cancelled"
													? "normal"
													: "active"
									}
								/>
								<Space wrap>
									<Tag color="success">成功 {job?.counts.success ?? 0}</Tag>
									<Tag>跳过 {job?.counts.skip ?? 0}</Tag>
									<Tag color="error">失败 {job?.counts.fail ?? 0}</Tag>
									<Text type="secondary">
										进度 {job?.progress.done ?? 0}/{job?.progress.total ?? 0}
									</Text>
								</Space>
								{job?.error && <Alert type="error" showIcon message={job.error} />}
							</Flex>
						</Card>

						<Card
							size="small"
							title={
								<Flex align="center" gap="small" wrap="wrap">
									<span>日志</span>
									<Text type="secondary" style={{fontSize: 12, fontWeight: 400}}>
										显示 {filteredLogs.length}/{logs.length}
									</Text>
								</Flex>
							}
							extra={
								<Space>
									<Button size="small" icon={<CopyOutlined />} onClick={() => void handleCopyLogs()}>
										复制
									</Button>
									<Button size="small" icon={<DownloadOutlined />} onClick={handleDownloadLogs}>
										下载 .txt
									</Button>
								</Space>
							}
						>
							<Flex vertical gap="small">
								<Flex wrap="wrap" gap="small" align="center">
									<Select
										mode="multiple"
										allowClear
										placeholder="按等级筛选"
										value={logLevelFilter}
										onChange={setLogLevelFilter}
										options={[...LOG_LEVEL_OPTIONS]}
										style={{minWidth: 220, flex: 1, maxWidth: 360}}
										maxTagCount="responsive"
									/>
									<Input
										allowClear
										placeholder="模糊搜索日志内容"
										value={logSearch}
										onChange={(e) => setLogSearch(e.target.value)}
										style={{minWidth: 200, flex: 1, maxWidth: 360}}
									/>
								</Flex>
								<div
									ref={logBoxRef}
									style={{
										maxHeight: 320,
										overflow: "auto",
										background: "#141414",
										border: "1px solid #303030",
										borderRadius: 6,
										padding: 12
									}}
								>
									<pre
										style={{
											margin: 0,
											whiteSpace: "pre-wrap",
											wordBreak: "break-word",
											fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
											fontSize: 12,
											lineHeight: 1.5
										}}
									>
										{logs.length === 0
											? "等待日志…"
											: filteredLogs.length === 0
												? "无匹配日志"
												: logText}
									</pre>
								</div>
							</Flex>
						</Card>

						<Flex justify="space-between">
							<Button
								onClick={() => {
									setCurrent(0);
									setJobId(null);
									setJob(null);
									setLogs([]);
									setLogLevelFilter([]);
									setLogSearch("");
									setAutoSchemaTables([]);
									lastLogIndexRef.current = -1;
								}}
							>
								返回连接
							</Button>
							<Button
								danger
								icon={<StopOutlined />}
								loading={cancelling}
								disabled={!job || TERMINAL_STATUSES.has(job.status)}
								onClick={() => void handleCancel()}
							>
								取消迁移
							</Button>
						</Flex>
					</Flex>
				)}
			</Flex>
		</div>
	);
}
