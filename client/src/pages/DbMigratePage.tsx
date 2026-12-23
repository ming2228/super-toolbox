import {copyToClipboard} from "../utils/utils.ts";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import {saveDownload} from "../utils/saveDownload.ts";
import {useEffect, useMemo, useRef, useState} from "react";
import {
	Alert,
	AutoComplete,
	Button,
	Card,
	Checkbox,
	Flex,
	Form,
	Input,
	InputNumber,
	Modal,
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
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import type {ColumnsType, TableProps} from "antd/es/table";
import {
	CopyOutlined,
	DownloadOutlined,
	StopOutlined
} from "@ant-design/icons";
import dbMigrate, {
	type DbMapping,
	type MigrateJobPublic,
	type MigrateLogEntry,
	type MysqlConnectionConfig,
	type MysqlServerConfig,
	type SourceObjects,
	type TableInfo,
	type TableSelection
} from "../http/dbMigrate.ts";
import MysqlConnSelectModal from "../components/dbMigrate/MysqlConnSelectModal.tsx";

const {Text} = Typography;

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
		password: c.password,
		connId: c.connId
	};
}

function connValid(c: MysqlServerConfig): boolean {
	if (c.connId) return true;
	const n = normalizeServer(c);
	return Boolean(n.host && n.user && n.port && n.port > 0);
}

function isValidMysqlDatabaseName(name: string): boolean {
	return name.length > 0 && name.length <= 64 && /^[A-Za-z0-9_$]+$/.test(name);
}

function withDatabase(server: MysqlServerConfig, database: string): MysqlConnectionConfig {
	return {...server, database};
}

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

type DbSelectionState = {
	objects: SourceObjects | null;
	tableSel: Record<string, TableSelection>;
	views: string[];
	procedures: string[];
	functions: string[];
	triggers: string[];
	events: string[];
	loading: boolean;
};

function emptyDbSelection(): DbSelectionState {
	return {
		objects: null,
		tableSel: {},
		views: [],
		procedures: [],
		functions: [],
		triggers: [],
		events: [],
		loading: false
	};
}

function dbHasAnySelection(st: DbSelectionState): boolean {
	const tableHit = Object.values(st.tableSel).some((t) => t.migrateSchema || t.migrateData);
	return (
		tableHit ||
		st.views.length > 0 ||
		st.procedures.length > 0 ||
		st.functions.length > 0 ||
		st.triggers.length > 0 ||
		st.events.length > 0
	);
}

function selectionCounts(st: DbSelectionState) {
	const tables = Object.values(st.tableSel).filter((t) => t.migrateSchema || t.migrateData);
	return {
		tables: tables.length,
		views: st.views.length,
		procedures: st.procedures.length,
		functions: st.functions.length,
		triggers: st.triggers.length,
		events: st.events.length
	};
}

function formatSelectionCounts(c: ReturnType<typeof selectionCounts>): string {
	const parts = [
		`表 ${c.tables}`,
		`视图 ${c.views}`,
		`存储过程 ${c.procedures}`,
		`函数 ${c.functions}`,
		`触发器 ${c.triggers}`,
		`事件 ${c.events}`
	];
	return parts.join(" · ");
}

function objectCheckboxTab(
	items: {name: string; label?: string}[],
	selected: string[],
	onChange: (v: string[]) => void,
	emptyText: string
) {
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
}

function SourceDbObjectPicker({
	state,
	onChange,
	onRefresh,
	sourceConnection
}: {
	state: DbSelectionState;
	onChange: (
		next: DbSelectionState | ((prev: DbSelectionState) => DbSelectionState)
	) => void;
	onRefresh: () => void;
	sourceConnection: MysqlConnectionConfig;
}) {
	const [tableFilter, setTableFilter] = useState("");
	const [tableSortField, setTableSortField] = useState<TableSortField | null>(null);
	const [tableSortOrder, setTableSortOrder] = useState<TableSortOrder | null>(null);
	const [queryModal, setQueryModal] = useState<{
		table: string;
		draft: string;
		loading: boolean;
	} | null>(null);
	const queryModalRef = useRef(queryModal);
	queryModalRef.current = queryModal;
	const queryValidateGenRef = useRef(0);

	useEffect(() => {
		return () => {
			queryValidateGenRef.current += 1;
		};
	}, []);

	const closeQueryModal = () => {
		queryValidateGenRef.current += 1;
		setQueryModal(null);
	};

	const filteredTables = useMemo(() => {
		const list = state.objects?.tables ?? [];
		const q = tableFilter.trim().toLowerCase();
		if (!q) return list;
		return list.filter((t) => t.name.toLowerCase().includes(q));
	}, [state.objects, tableFilter]);

	const displayedTables = useMemo(() => {
		if (!tableSortField || !tableSortOrder) return filteredTables;
		const dir = tableSortOrder === "ascend" ? 1 : -1;
		return [...filteredTables].sort((a, b) => compareTables(a, b, tableSortField) * dir);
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

	const patchTableSel = (updater: (prev: Record<string, TableSelection>) => Record<string, TableSelection>) => {
		onChange((cur) => ({...cur, tableSel: updater(cur.tableSel)}));
	};

	const setAllSchema = (checked: boolean) => {
		patchTableSel((prev) => {
			const next = {...prev};
			for (const t of filteredTables) {
				next[t.name] = {
					...(next[t.name] ?? {name: t.name, migrateSchema: false, migrateData: false}),
					migrateSchema: checked
				};
			}
			return next;
		});
	};

	const setAllData = (checked: boolean) => {
		patchTableSel((prev) => {
			const next = {...prev};
			for (const t of filteredTables) {
				next[t.name] = {
					...(next[t.name] ?? {name: t.name, migrateSchema: false, migrateData: false}),
					migrateData: checked
				};
			}
			return next;
		});
	};

	const clearTableSel = () => {
		patchTableSel((prev) => {
			const next = {...prev};
			for (const t of filteredTables) {
				next[t.name] = {name: t.name, migrateSchema: false, migrateData: false};
			}
			return next;
		});
	};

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
						checked={state.tableSel[row.name]?.migrateSchema ?? false}
						onChange={(e) =>
							patchTableSel((prev) => ({
								...prev,
								[row.name]: {
									...(prev[row.name] ?? {
										name: row.name,
										migrateSchema: false,
										migrateData: false
									}),
									migrateSchema: e.target.checked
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
						checked={state.tableSel[row.name]?.migrateData ?? false}
						onChange={(e) =>
							patchTableSel((prev) => ({
								...prev,
								[row.name]: {
									...(prev[row.name] ?? {
										name: row.name,
										migrateSchema: false,
										migrateData: false
									}),
									migrateData: e.target.checked
								}
							}))
						}
					/>
				)
			},
			{
				title: "自定义查询",
				key: "dataQuery",
				width: 100,
				align: "center",
				render: (_, row) => {
					const sel = state.tableSel[row.name];
					const enabled = sel?.migrateData ?? false;
					const set = Boolean(sel?.dataQuery?.trim());
					return (
						<Button
							type="link"
							size="small"
							disabled={!enabled}
							title={set ? sel?.dataQuery : undefined}
							onClick={() =>
								setQueryModal({
									table: row.name,
									draft: sel?.dataQuery ?? `SELECT * FROM \`${row.name}\``,
									loading: false
								})
							}
						>
							{set ? "已设置" : "设置"}
						</Button>
					);
				}
			}
		],
		// state.tableSel identity changes with onChange; columns need fresh checkboxes
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[state.tableSel, tableSortField, tableSortOrder, state]
	);

	const handleQueryModalOk = async () => {
		if (!queryModal || queryModal.loading) return;
		const {table, draft} = queryModal;
		const gen = queryValidateGenRef.current;
		setQueryModal({...queryModal, loading: true});
		try {
			const res = await dbMigrate.validateDataQuery(sourceConnection, table, draft);
			if (gen !== queryValidateGenRef.current) return;
			const modal = queryModalRef.current;
			if (!modal || modal.table !== table) return;
			if (res.code !== 200 || !res.result) {
				message.error(res.message || "校验失败");
				setQueryModal((prev) =>
					prev && prev.table === table && gen === queryValidateGenRef.current
						? {...prev, loading: false}
						: prev
				);
				return;
			}
			const trimmed = draft.trim();
			patchTableSel((prev) => ({
				...prev,
				[table]: {
					...(prev[table] ?? {name: table, migrateSchema: false, migrateData: false}),
					dataQuery: trimmed
				}
			}));
			if (res.result.extraColumns.length > 0) {
				message.success(
					`已设置（多余列将被忽略：${res.result.extraColumns.join(", ")}）`
				);
			} else {
				message.success("已设置");
			}
			closeQueryModal();
		} catch {
			if (gen !== queryValidateGenRef.current) return;
			message.error("请求失败");
			setQueryModal((prev) =>
				prev && prev.table === table && gen === queryValidateGenRef.current
					? {...prev, loading: false}
					: prev
			);
		}
	};

	const handleQueryModalClear = () => {
		if (!queryModal || queryModal.loading) return;
		const {table} = queryModal;
		patchTableSel((prev) => {
			const cur = prev[table];
			if (!cur) return prev;
			const next = {...cur};
			delete next.dataQuery;
			return {...prev, [table]: next};
		});
		closeQueryModal();
	};

	return (
		<Flex vertical gap="middle">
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
				<Button loading={state.loading} onClick={onRefresh}>
					刷新
				</Button>
			</Flex>

			<Table<TableInfo>
				size="small"
				rowKey="name"
				loading={state.loading}
				columns={tableColumns}
				dataSource={displayedTables}
				onChange={onTableChange}
				pagination={{pageSize: 10, showSizeChanger: true}}
				scroll={{x: 820}}
			/>

			<Modal
				title={queryModal ? `自定义数据查询 — ${queryModal.table}` : "自定义数据查询"}
				open={Boolean(queryModal)}
				onCancel={closeQueryModal}
				destroyOnClose
				footer={[
					<Button key="cancel" onClick={closeQueryModal}>
						取消
					</Button>,
					<Button
						key="clear"
						disabled={queryModal?.loading}
						onClick={handleQueryModalClear}
					>
						清除
					</Button>,
					<Button
						key="ok"
						type="primary"
						loading={queryModal?.loading}
						onClick={() => void handleQueryModalOk()}
					>
						确定
					</Button>
				]}
			>
				<Alert
					type="info"
					showIcon
					style={{marginBottom: 12}}
					message="说明"
					description="仅单条 SELECT（允许 WITH）；可不写 LIMIT；写了则总数不超过该值；列可少于表字段，多出列插入时剔除。"
				/>
				<Input.TextArea
					rows={8}
					value={queryModal?.draft ?? ""}
					disabled={queryModal?.loading}
					onChange={(e) =>
						setQueryModal((prev) =>
							prev ? {...prev, draft: e.target.value} : null
						)
					}
					style={{fontFamily: "monospace"}}
					placeholder="SELECT ... FROM `table`"
				/>
			</Modal>

			<Tabs
				items={[
					{
						key: "views",
						label: `视图 (${state.views.length}/${state.objects?.views.length ?? 0})`,
						children: objectCheckboxTab(
							state.objects?.views ?? [],
							state.views,
							(views) => onChange({...state, views}),
							"无视图"
						)
					},
					{
						key: "procedures",
						label: `存储过程 (${state.procedures.length}/${state.objects?.procedures.length ?? 0})`,
						children: objectCheckboxTab(
							state.objects?.procedures ?? [],
							state.procedures,
							(procedures) => onChange({...state, procedures}),
							"无存储过程"
						)
					},
					{
						key: "functions",
						label: `函数 (${state.functions.length}/${state.objects?.functions.length ?? 0})`,
						children: objectCheckboxTab(
							state.objects?.functions ?? [],
							state.functions,
							(functions) => onChange({...state, functions}),
							"无函数"
						)
					},
					{
						key: "triggers",
						label: `触发器 (${state.triggers.length}/${state.objects?.triggers.length ?? 0})`,
						children: objectCheckboxTab(
							(state.objects?.triggers ?? []).map((t) => ({
								name: t.name,
								label: `${t.name} @ ${t.tableName}`
							})),
							state.triggers,
							(triggers) => onChange({...state, triggers}),
							"无触发器"
						)
					},
					{
						key: "events",
						label: `事件 (${state.events.length}/${state.objects?.events.length ?? 0})`,
						children: objectCheckboxTab(
							state.objects?.events ?? [],
							state.events,
							(events) => onChange({...state, events}),
							"无事件"
						)
					}
				]}
			/>
		</Flex>
	);
}

type ConnSide = "source" | "target";

function ConnectionFormCard({
	title,
	value,
	onChange,
	tested,
	testing,
	onTest,
	onSelectSaved,
	savedConnName
}: {
	title: string;
	value: MysqlServerConfig;
	onChange: (next: MysqlServerConfig) => void;
	tested: boolean;
	testing: boolean;
	onTest: () => void;
	onSelectSaved: () => void;
	savedConnName?: string;
}) {
	const handleFieldChange = (field: keyof MysqlServerConfig, val: string | number) => {
		onChange({...value, [field]: val, connId: undefined});
	};

	return (
		<Card
			title={
				<Flex align="center" gap="small">
					<span>{title}</span>
					{tested ? <Tag color="success">已测通</Tag> : <Tag>未测试</Tag>}
				</Flex>
			}
			style={{flex: 1, minWidth: 280}}
			extra={
				<Space size="small">
					{savedConnName && <Tag color="blue">{savedConnName}</Tag>}
					<Button size="small" onClick={onSelectSaved}>
						选择已有连接
					</Button>
				</Space>
			}
		>
			<Form layout="vertical" size="middle">
				<Form.Item label="主机" required>
					<Input
						value={value.host}
						onChange={(e) => handleFieldChange("host", e.target.value)}
						placeholder="127.0.0.1"
					/>
				</Form.Item>
				<Form.Item label="端口" required>
					<InputNumber
						style={{width: "100%"}}
						min={1}
						max={65535}
						value={value.port}
						onChange={(port) => handleFieldChange("port", port ?? 3306)}
					/>
				</Form.Item>
				<Form.Item label="用户" required>
					<Input
						value={value.user}
						onChange={(e) => handleFieldChange("user", e.target.value)}
						placeholder="root"
					/>
				</Form.Item>
				<Form.Item label="密码">
					<Input.Password
						value={value.password}
						onChange={(e) => handleFieldChange("password", e.target.value)}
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
	const keepAliveActive = useKeepAliveActive();
	const [current, setCurrent] = useState(0);

	const [source, setSource] = useState<MysqlServerConfig>(emptyServer);
	const [target, setTarget] = useState<MysqlServerConfig>(emptyServer);
	const [sourceConnName, setSourceConnName] = useState<string>("");
	const [targetConnName, setTargetConnName] = useState<string>("");
	const [sourceTested, setSourceTested] = useState(false);
	const [targetTested, setTargetTested] = useState(false);
	const [testingSide, setTestingSide] = useState<ConnSide | null>(null);
	const [sourceSelectOpen, setSourceSelectOpen] = useState(false);
	const [targetSelectOpen, setTargetSelectOpen] = useState(false);

	const [sourceDatabases, setSourceDatabases] = useState<string[]>([]);
	const [targetDatabases, setTargetDatabases] = useState<string[]>([]);
	const [mappings, setMappings] = useState<DbMappingDraft[]>([]);
	const [byDb, setByDb] = useState<Record<string, DbSelectionState>>({});
	const [activeSourceDb, setActiveSourceDb] = useState<string>("");
	const byDbRef = useRef(byDb);
	byDbRef.current = byDb;
	const loadObjectsGenRef = useRef<Record<string, number>>({});

	const [autoSchemaTables, setAutoSchemaTables] = useState<string[]>([]);
	const [jobId, setJobId] = useState<string | null>(null);
	const [job, setJob] = useState<MigrateJobPublic | null>(null);
	const [logs, setLogs] = useState<MigrateLogEntry[]>([]);
	const [logLevelFilter, setLogLevelFilter] = useState<string[]>([]);
	const [logSearch, setLogSearch] = useState("");
	const [starting, setStarting] = useState(false);
	const [cancelling, setCancelling] = useState(false);
	const lastLogIndexRef = useRef(-1);
	const logBoxRef = useRef<HTMLDivElement>(null);

	const updateSource = (next: MysqlServerConfig) => {
		setSource(next);
		setSourceConnName("");
		setSourceTested(false);
		setSourceDatabases([]);
		setMappings([]);
		setByDb({});
		setActiveSourceDb("");
	};
	const updateTarget = (next: MysqlServerConfig) => {
		setTarget(next);
		setTargetConnName("");
		setTargetTested(false);
		setTargetDatabases([]);
	};

	const testSeq = useRef({source: 0, target: 0});
	useDataImportSuccess("mysql", ({overwritten}) => {
		const changedSource = source.connId && overwritten.mysql?.includes(sourceConnName);
		const changedTarget = target.connId && overwritten.mysql?.includes(targetConnName);
		if (!changedSource && !changedTarget) return;
		if (changedSource) {
			testSeq.current.source++;
			setSourceTested(false);
			setSourceDatabases([]);
			for (const db of Object.keys(loadObjectsGenRef.current)) loadObjectsGenRef.current[db]++;
			setByDb({});
			setActiveSourceDb("");
			setMappings([]);
		}
		if (changedTarget) {
			testSeq.current.target++;
			setTargetTested(false);
			setTargetDatabases([]);
		}
		if (testingSide === "source" ? changedSource : changedTarget) setTestingSide(null);
		if (current !== 4) setCurrent(0);
		message.warning("已选 MySQL 连接被导入覆盖，请重新测试连接");
	});

	const handleTest = async (side: ConnSide) => {
		const conn = side === "source" ? source : target;
		if (!connValid(conn)) {
			message.warning("请填写完整的连接信息（主机、端口、用户）");
			return;
		}
		const seq = ++testSeq.current[side];
		setTestingSide(side);
		try {
			const normalized = normalizeServer(conn);
			const res = await dbMigrate.testConnection(normalized);
			if (seq !== testSeq.current[side]) return;
			if (res.code === 200 && res.result) {
				message.success(`${side === "source" ? "源" : "目标"}连接成功：${res.result.version}`);
				try {
					const dbsRes = await dbMigrate.listDatabases(normalized);
					if (seq !== testSeq.current[side]) return;
					if (dbsRes.code === 200 && dbsRes.result) {
						if (side === "source") {
							setSourceDatabases(dbsRes.result);
							setSourceTested(true);
							const allowed = new Set(dbsRes.result);
							setMappings((prev) =>
								prev.filter((m) => allowed.has(m.sourceDatabase))
							);
							setByDb((prev) => {
								const next: Record<string, DbSelectionState> = {};
								for (const [k, v] of Object.entries(prev)) {
									if (allowed.has(k)) next[k] = v;
								}
								return next;
							});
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
					if (seq !== testSeq.current[side]) return;
					message.error("获取数据库列表失败");
					if (side === "source") setSourceTested(true);
					else setTargetTested(true);
				}
			} else {
				message.error(res.message || "连接失败");
			}
		} catch {
			if (seq === testSeq.current[side]) message.error("请求失败");
		} finally {
			if (seq === testSeq.current[side]) setTestingSide(null);
		}
	};

	const selectedSourceDbs = useMemo(
		() => mappings.map((m) => m.sourceDatabase),
		[mappings]
	);

	const onSourceDatabasesChange = (selected: string[]) => {
		const selectedSet = new Set(selected);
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
		setByDb((prev) => {
			const next: Record<string, DbSelectionState> = {};
			for (const [k, v] of Object.entries(prev)) {
				if (selectedSet.has(k)) next[k] = v;
			}
			return next;
		});
		setActiveSourceDb((prev) => (selectedSet.has(prev) ? prev : selected[0] ?? ""));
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

	const hasAnySelection = useMemo(
		() => mappings.some((m) => {
			const st = byDb[m.sourceDatabase];
			return st ? dbHasAnySelection(st) : false;
		}),
		[mappings, byDb]
	);

	const sharedTargetGroups = useMemo(() => {
		const byTarget = new Map<string, string[]>();
		for (const m of mappings) {
			const key = m.targetDatabase.trim();
			if (!key) continue;
			const list = byTarget.get(key) ?? [];
			list.push(m.sourceDatabase);
			byTarget.set(key, list);
		}
		return [...byTarget.entries()].filter(([, sources]) => sources.length > 1);
	}, [mappings]);

	const loadObjectsForDb = async (sourceDb: string, force = false) => {
		const cur = byDbRef.current[sourceDb];
		if (!force && (cur?.objects != null || cur?.loading)) return;

		const gen = (loadObjectsGenRef.current[sourceDb] =
			(loadObjectsGenRef.current[sourceDb] ?? 0) + 1);

		const loadingState: DbSelectionState = {
			...(cur ?? emptyDbSelection()),
			loading: true,
			...(force ? {objects: null} : {})
		};
		byDbRef.current = {...byDbRef.current, [sourceDb]: loadingState};
		setByDb((prev) => ({...prev, [sourceDb]: loadingState}));

		try {
			const res = await dbMigrate.listObjects(
				withDatabase(normalizeServer(source), sourceDb)
			);
			if (gen !== loadObjectsGenRef.current[sourceDb]) return;
			if (res.code === 200 && res.result) {
				setByDb((prev) => {
					const existing = prev[sourceDb] ?? emptyDbSelection();
					const tableSel: Record<string, TableSelection> = {};
					for (const t of res.result!.tables) {
						tableSel[t.name] = existing.tableSel[t.name] ?? {
							name: t.name,
							migrateSchema: false,
							migrateData: false
						};
					}
					const next: DbSelectionState = {
						...existing,
						objects: res.result!,
						tableSel,
						loading: false
					};
					byDbRef.current = {...byDbRef.current, [sourceDb]: next};
					return {...prev, [sourceDb]: next};
				});
			} else {
				message.error(res.message || "获取对象列表失败");
				setByDb((prev) => {
					const next: DbSelectionState = {
						...(prev[sourceDb] ?? emptyDbSelection()),
						loading: false
					};
					byDbRef.current = {...byDbRef.current, [sourceDb]: next};
					return {...prev, [sourceDb]: next};
				});
			}
		} catch {
			if (gen !== loadObjectsGenRef.current[sourceDb]) return;
			message.error("请求失败");
			setByDb((prev) => {
				const next: DbSelectionState = {
					...(prev[sourceDb] ?? emptyDbSelection()),
					loading: false
				};
				byDbRef.current = {...byDbRef.current, [sourceDb]: next};
				return {...prev, [sourceDb]: next};
			});
		}
	};

	useEffect(() => {
		if (current !== 2 || !activeSourceDb) return;
		void loadObjectsForDb(activeSourceDb);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [current, activeSourceDb]);

	const targetOptions = useMemo(
		() => targetDatabases.map((d) => ({value: d})),
		[targetDatabases]
	);

	useEffect(() => {
		if (!keepAliveActive || current !== 4 || !jobId) return;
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
	}, [keepAliveActive, current, jobId]);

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

	const handleStart = async () => {
		if (!hasAnySelection) {
			message.warning("请至少选择一个迁移对象");
			return;
		}
		setStarting(true);
		try {
			const payload: DbMapping[] = mappings.map((row) => {
				const s = byDb[row.sourceDatabase] ?? emptyDbSelection();
				return {
					sourceDatabase: row.sourceDatabase,
					targetDatabase: row.targetDatabase,
					selection: {
						tables: Object.values(s.tableSel)
							.filter((t) => t.migrateSchema || t.migrateData)
							.map((t) => ({
								name: t.name,
								migrateSchema: t.migrateSchema,
								migrateData: t.migrateData,
								...(t.migrateData && t.dataQuery?.trim()
									? {dataQuery: t.dataQuery.trim()}
									: {})
							})),
						views: s.views,
						procedures: s.procedures,
						functions: s.functions,
						triggers: s.triggers,
						events: s.events
					}
				};
			});
			const res = await dbMigrate.createJob(
				normalizeServer(source),
				normalizeServer(target),
				payload
			);
			if (res.code === 200 && res.result) {
				setJobId(res.result.jobId);
				setAutoSchemaTables(res.result.autoSchemaTables ?? []);
				setJob(null);
				setLogs([]);
				setLogLevelFilter([]);
				setLogSearch("");
				lastLogIndexRef.current = -1;
				setCurrent(4);
			} else {
				message.error(res.message || "创建任务失败");
			}
		} catch {
			message.error("请求失败");
		} finally {
			setStarting(false);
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
			await copyToClipboard(logText);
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
		void saveDownload(blob, `db-migrate-${jobId ?? "logs"}.txt`);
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
		<div className="page-container">
			<Flex vertical gap="large" style={{flex: 1, minHeight: 0}}>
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
								onSelectSaved={() => setSourceSelectOpen(true)}
								savedConnName={sourceConnName}
							/>
							<ConnectionFormCard
								title="目标实例"
								value={target}
								onChange={updateTarget}
								tested={targetTested}
								testing={testingSide === "target"}
								onTest={() => void handleTest("target")}
								onSelectSaved={() => setTargetSelectOpen(true)}
								savedConnName={targetConnName}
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
								onClick={() => {
									const first = mappings[0]?.sourceDatabase ?? "";
									setActiveSourceDb(first);
									setCurrent(2);
								}}
							>
								下一步
							</Button>
						</Flex>
					</Flex>
				)}

			{current === 2 && (
				<Flex vertical style={{height: "calc(100% - 200px)", minHeight: 500}}>
					<div style={{flexShrink: 0}}>
						<Tabs
							activeKey={activeSourceDb || undefined}
							onChange={(key) => setActiveSourceDb(key)}
							items={mappings.map((m) => ({
								key: m.sourceDatabase,
								label: m.sourceDatabase
							}))}
						/>
					</div>
					<div style={{flex: 1, overflow: "auto", minHeight: 0, paddingBottom: 12}}>
						{activeSourceDb ? (
							<SourceDbObjectPicker
								key={activeSourceDb}
								state={byDb[activeSourceDb] ?? emptyDbSelection()}
								sourceConnection={withDatabase(
									normalizeServer(source),
									activeSourceDb
								)}
								onChange={(nextOrUpdater) => {
									setByDb((prev) => {
										const cur = prev[activeSourceDb] ?? emptyDbSelection();
										const next =
											typeof nextOrUpdater === "function"
												? nextOrUpdater(cur)
												: nextOrUpdater;
										byDbRef.current = {...byDbRef.current, [activeSourceDb]: next};
										return {...prev, [activeSourceDb]: next};
									});
								}}
								onRefresh={() => void loadObjectsForDb(activeSourceDb, true)}
							/>
						) : (
							<Alert type="info" showIcon message="请先在上一步选择源库" />
						)}
					</div>
					<div style={{flexShrink: 0, paddingTop: 12, borderTop: "1px solid #f0f0f0"}}>
						<Flex justify="space-between">
							<Button onClick={() => setCurrent(1)}>上一步</Button>
							<Button
								type="primary"
								disabled={!hasAnySelection}
								onClick={() => setCurrent(3)}
							>
								下一步
							</Button>
						</Flex>
					</div>
				</Flex>
			)}

				{current === 3 && (
					<Flex vertical gap="middle">
						<Card title="确认">
							<Flex vertical gap="middle">
								{sharedTargetGroups.length > 0 && (
									<Alert
										type="warning"
										showIcon
										message="多个源库映射到同一目标库"
										description={sharedTargetGroups
											.map(
												([targetDb, sources]) =>
													`${sources.join("、")} → ${targetDb}`
											)
											.join("；")}
									/>
								)}
								{mappings.map((m) => {
									const st = byDb[m.sourceDatabase] ?? emptyDbSelection();
									const counts = selectionCounts(st);
									const willCreate =
										m.targetDatabase.length > 0 &&
										!targetDatabases.includes(m.targetDatabase);
									return (
										<Flex
											key={m.sourceDatabase}
											vertical
											gap={4}
											style={{
												paddingBottom: 8,
												borderBottom: "1px solid rgba(0,0,0,0.06)"
											}}
										>
											<Flex align="center" gap="small" wrap="wrap">
												<Text code>{m.sourceDatabase}</Text>
												<Text type="secondary">→</Text>
												<Text code>{m.targetDatabase}</Text>
												{willCreate && (
													<Tag color="processing">将创建</Tag>
												)}
											</Flex>
											<Text type="secondary" style={{fontSize: 12}}>
												{formatSelectionCounts(counts)}
											</Text>
										</Flex>
									);
								})}
							</Flex>
						</Card>
						<Flex justify="space-between">
							<Button onClick={() => setCurrent(2)}>上一步</Button>
							<Button
								type="primary"
								loading={starting}
								disabled={!hasAnySelection}
								onClick={() => void handleStart()}
							>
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
			<MysqlConnSelectModal
				open={sourceSelectOpen}
				onCancel={() => setSourceSelectOpen(false)}
				onSelect={(connId, connName) => {
					setSource({host: "", port: 3306, user: "", password: "", connId});
					setSourceConnName(connName);
					setSourceTested(false);
					setSourceSelectOpen(false);
				}}
			/>
			<MysqlConnSelectModal
				open={targetSelectOpen}
				onCancel={() => setTargetSelectOpen(false)}
				onSelect={(connId, connName) => {
					setTarget({host: "", port: 3306, user: "", password: "", connId});
					setTargetConnName(connName);
					setTargetTested(false);
					setTargetSelectOpen(false);
				}}
			/>
		</div>
	);
}
