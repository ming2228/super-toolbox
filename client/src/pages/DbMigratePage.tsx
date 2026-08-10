import {useEffect, useMemo, useRef, useState} from "react";
import {Link} from "react-router-dom";
import {
	Alert,
	AutoComplete,
	Button,
	Card,
	Flex,
	Form,
	Input,
	InputNumber,
	Progress,
	Select,
	Space,
	Steps,
	Tag,
	Typography,
	message
} from "antd";
import {
	ArrowLeftOutlined,
	CopyOutlined,
	DownloadOutlined,
	StopOutlined
} from "@ant-design/icons";
import dbMigrate, {
	type MigrateJobPublic,
	type MigrateLogEntry,
	type MysqlServerConfig
} from "../http/dbMigrate.ts";

const {Title, Text} = Typography;

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

const LOG_LEVEL_OPTIONS = [
	{value: "info", label: "info"},
	{value: "success", label: "success"},
	{value: "skip", label: "skip"},
	{value: "warn", label: "warn"},
	{value: "error", label: "error"}
] as const;

type DbMappingDraft = {
	sourceDatabase: string;
	targetDatabase: string;
};

function formatLogLine(l: MigrateLogEntry): string {
	const time = new Date(l.ts).toLocaleTimeString();
	return `[${time}] [${l.level}] ${l.message}`;
}

function emptyServer(): MysqlServerConfig {
	return {
		host: "127.0.0.1",
		port: 3306,
		user: "root",
		password: ""
	};
}

function normalizeServer(c: MysqlServerConfig): MysqlServerConfig {
	return {
		host: c.host.trim(),
		port: c.port ?? 3306,
		user: c.user.trim(),
		password: c.password
	};
}

function connValid(c: MysqlServerConfig): boolean {
	const n = normalizeServer(c);
	return Boolean(n.host && n.user && n.port && n.port > 0);
}

function isValidMysqlDatabaseName(name: string): boolean {
	return name.length > 0 && name.length <= 64 && /^[A-Za-z0-9_$]+$/.test(name);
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
	value: MysqlServerConfig;
	onChange: (next: MysqlServerConfig) => void;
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
				<Button type="primary" loading={testing} onClick={onTest} block>
					测试连接
				</Button>
			</Form>
		</Card>
	);
}

export default function DbMigratePage() {
	const [current, setCurrent] = useState(0);

	const [source, setSource] = useState<MysqlServerConfig>(emptyServer);
	const [target, setTarget] = useState<MysqlServerConfig>(emptyServer);
	const [sourceTested, setSourceTested] = useState(false);
	const [targetTested, setTargetTested] = useState(false);
	const [testingSide, setTestingSide] = useState<ConnSide | null>(null);

	const [sourceDatabases, setSourceDatabases] = useState<string[]>([]);
	const [targetDatabases, setTargetDatabases] = useState<string[]>([]);
	const [mappings, setMappings] = useState<DbMappingDraft[]>([]);

	const [autoSchemaTables, setAutoSchemaTables] = useState<string[]>([]);
	const [jobId, setJobId] = useState<string | null>(null);
	const [job, setJob] = useState<MigrateJobPublic | null>(null);
	const [logs, setLogs] = useState<MigrateLogEntry[]>([]);
	const [logLevelFilter, setLogLevelFilter] = useState<string[]>([]);
	const [logSearch, setLogSearch] = useState("");
	const [cancelling, setCancelling] = useState(false);
	const lastLogIndexRef = useRef(-1);
	const logBoxRef = useRef<HTMLDivElement>(null);

	const updateSource = (next: MysqlServerConfig) => {
		setSource(next);
		setSourceTested(false);
		setSourceDatabases([]);
		setMappings([]);
	};
	const updateTarget = (next: MysqlServerConfig) => {
		setTarget(next);
		setTargetTested(false);
		setTargetDatabases([]);
	};

	const handleTest = async (side: ConnSide) => {
		const conn = side === "source" ? source : target;
		if (!connValid(conn)) {
			message.warning("请填写完整的连接信息（主机、端口、用户）");
			return;
		}
		setTestingSide(side);
		try {
			const normalized = normalizeServer(conn);
			const res = await dbMigrate.testConnection(normalized);
			if (res.code === 200 && res.result) {
				message.success(`${side === "source" ? "源" : "目标"}连接成功：${res.result.version}`);
				try {
					const dbsRes = await dbMigrate.listDatabases(normalized);
					if (dbsRes.code === 200 && dbsRes.result) {
						if (side === "source") {
							setSourceDatabases(dbsRes.result);
							setSourceTested(true);
							setMappings((prev) =>
								prev.filter((m) => dbsRes.result!.includes(m.sourceDatabase))
							);
						} else {
							setTargetDatabases(dbsRes.result);
							setTargetTested(true);
						}
					} else {
						message.error(dbsRes.message || "获取数据库列表失败");
						if (side === "source") setSourceTested(true);
						else setTargetTested(true);
					}
				} catch {
					message.error("获取数据库列表失败");
					if (side === "source") setSourceTested(true);
					else setTargetTested(true);
				}
			} else {
				message.error(res.message || "连接失败");
			}
		} catch {
			message.error("请求失败");
		} finally {
			setTestingSide(null);
		}
	};

	const selectedSourceDbs = useMemo(
		() => mappings.map((m) => m.sourceDatabase),
		[mappings]
	);

	const onSourceDatabasesChange = (selected: string[]) => {
		setMappings((prev) => {
			const bySource = new Map(prev.map((m) => [m.sourceDatabase, m]));
			return selected.map(
				(src) =>
					bySource.get(src) ?? {
						sourceDatabase: src,
						targetDatabase: src
					}
			);
		});
	};

	const updateMappingTarget = (sourceDatabase: string, targetDatabase: string) => {
		setMappings((prev) =>
			prev.map((m) =>
				m.sourceDatabase === sourceDatabase ? {...m, targetDatabase} : m
			)
		);
	};

	const mappingsValid =
		mappings.length >= 1 &&
		mappings.every((m) => isValidMysqlDatabaseName(m.targetDatabase));

	const targetOptions = useMemo(
		() => targetDatabases.map((d) => ({value: d})),
		[targetDatabases]
	);

	useEffect(() => {
		if (current !== 4 || !jobId) return;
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
						{title: "库映射"},
						{title: "选择对象"},
						{title: "确认"},
						{title: "进度"}
					]}
				/>

				{current === 0 && (
					<Flex vertical gap="middle">
						<Flex gap="middle" wrap="wrap">
							<ConnectionFormCard
								title="源实例"
								value={source}
								onChange={updateSource}
								tested={sourceTested}
								testing={testingSide === "source"}
								onTest={() => void handleTest("source")}
							/>
							<ConnectionFormCard
								title="目标实例"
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
					<Flex vertical gap="middle">
						<Card title="选择源库">
							<Select
								mode="multiple"
								allowClear
								showSearch
								placeholder="多选源库"
								style={{width: "100%"}}
								options={sourceDatabases.map((d) => ({value: d, label: d}))}
								value={selectedSourceDbs}
								onChange={onSourceDatabasesChange}
								optionFilterProp="label"
							/>
						</Card>

						{mappings.length > 0 && (
							<Card title="库映射">
								<Flex vertical gap="middle">
									{mappings.map((m) => {
										const willCreate =
											m.targetDatabase.length > 0 &&
											!targetDatabases.includes(m.targetDatabase);
										const invalid =
											m.targetDatabase.length > 0 &&
											!isValidMysqlDatabaseName(m.targetDatabase);
										return (
											<Flex
												key={m.sourceDatabase}
												align="center"
												gap="small"
												wrap="wrap"
											>
												<Text code style={{minWidth: 120}}>
													{m.sourceDatabase}
												</Text>
												<Text type="secondary">→</Text>
												<AutoComplete
													options={targetOptions}
													value={m.targetDatabase}
													onChange={(v) =>
														updateMappingTarget(m.sourceDatabase, v)
													}
													filterOption={(input, option) =>
														String(option?.value ?? "")
															.toLowerCase()
															.includes(input.toLowerCase())
													}
													placeholder="目标库名"
													style={{width: 240}}
													status={invalid ? "error" : undefined}
												/>
												{willCreate && !invalid && (
													<Tag color="processing">将创建</Tag>
												)}
												{invalid && (
													<Text type="danger" style={{fontSize: 12}}>
														仅允许字母数字_$，最长 64
													</Text>
												)}
											</Flex>
										);
									})}
								</Flex>
							</Card>
						)}

						{mappings.length === 0 && (
							<Alert type="info" showIcon message="请至少选择一个源库并映射目标库" />
						)}

						<Flex justify="space-between">
							<Button onClick={() => setCurrent(0)}>上一步</Button>
							<Button
								type="primary"
								disabled={!mappingsValid}
								onClick={() => setCurrent(2)}
							>
								下一步
							</Button>
						</Flex>
					</Flex>
				)}

				{current === 2 && (
					<Flex vertical gap="middle">
						<Card title="选择对象">
							<Text type="secondary">对象勾选将在后续任务中完成。</Text>
						</Card>
						<Flex justify="space-between">
							<Button onClick={() => setCurrent(1)}>上一步</Button>
							<Button type="primary" onClick={() => setCurrent(3)}>
								下一步
							</Button>
						</Flex>
					</Flex>
				)}

				{current === 3 && (
					<Flex vertical gap="middle">
						<Card title="确认">
							<Flex vertical gap="small">
								{mappings.map((m) => (
									<Text key={m.sourceDatabase}>
										{m.sourceDatabase} → {m.targetDatabase}
										{!targetDatabases.includes(m.targetDatabase) && (
											<Tag color="processing" style={{marginLeft: 8}}>
												将创建
											</Tag>
										)}
									</Text>
								))}
								<Alert
									type="info"
									showIcon
									message="创建任务将在后续任务中接入"
								/>
							</Flex>
						</Card>
						<Flex justify="space-between">
							<Button onClick={() => setCurrent(2)}>上一步</Button>
							<Button type="primary" disabled>
								开始迁移
							</Button>
						</Flex>
					</Flex>
				)}

				{current === 4 && (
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
