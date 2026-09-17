import {useCallback, useEffect, useRef, useState, type Key} from "react";
import {
	Button,
	Drawer,
	Flex,
	Input,
	InputNumber,
	Modal,
	Select,
	Space,
	Table,
	Tag,
	Tooltip,
	Typography,
	message
} from "antd";
import {MinusCircleOutlined, PlusOutlined} from "@ant-design/icons";
import type {RedisBatchWrite} from "../../utils/redisBatchValidate.ts";
import {validateRedisBatchRequest} from "../../utils/redisBatchValidate.ts";
import {
	countMismatchesForTarget,
	mapMismatchesToForceItems,
	mergeRedisBatchDeletes,
	omitBlankRedisBatchWriteRows,
	parseRedisBatchWriteRows,
	commitRedisBatchDeleteDraft
} from "../../utils/redisBatchForm.ts";
import {collectLeafRedisKeysFromChecked} from "../../utils/redisTreeUi.ts";
import redis from "../../http/redis.ts";
import RedisTypeMismatchModal from "./RedisTypeMismatchModal.tsx";

const {Text} = Typography;

const KEY_TYPE_OPTIONS: {value: RedisTool.KeyType; label: string}[] = [
	{value: "string", label: "string"},
	{value: "hash", label: "hash"},
	{value: "list", label: "list"},
	{value: "set", label: "set"},
	{value: "zset", label: "zset"}
];

type WriteRow = {
	id: number;
	key: string;
	type: RedisTool.KeyType;
	value: string;
	ttl?: number;
};

interface Props {
	open: boolean;
	onClose: () => void;
	connections: RedisTool.Connection[];
	selectedDbPreferences: Record<string, number>;
	checkedKeys: Key[];
	defaultConnectionId?: string;
	withVaultUnlock?: (action: () => void | Promise<void>) => Promise<boolean>;
	onDone?: (payload: {
		results?: RedisTool.RedisBatchTargetResult[];
		forceResults?: RedisTool.RedisBatchForceResult["results"];
	}) => void;
}

function dbSelectOptions(selected: number): {value: number; label: string}[] {
	const dbs = new Set<number>();
	for (let i = 0; i < 16; i++) dbs.add(i);
	dbs.add(selected);
	return [...dbs].sort((a, b) => a - b).map((db) => ({value: db, label: String(db)}));
}

function defaultDb(conn: RedisTool.Connection, selectedDbPreferences: Record<string, number>): number {
	return selectedDbPreferences[conn.id] ?? conn.db;
}

export default function RedisBatchDrawer({
	open,
	onClose,
	connections,
	selectedDbPreferences,
	checkedKeys,
	defaultConnectionId,
	withVaultUnlock,
	onDone
}: Props) {
	const writeIdRef = useRef(1);
	const lastWritesRef = useRef<RedisBatchWrite[]>([]);
	const [targets, setTargets] = useState<{connectionId: string; db: number}[]>([]);
	const [deletes, setDeletes] = useState<string[]>([]);
	const [deleteDraft, setDeleteDraft] = useState("");
	const [writeRows, setWriteRows] = useState<WriteRow[]>([]);
	const [running, setRunning] = useState(false);
	const [forceLoading, setForceLoading] = useState(false);
	const [results, setResults] = useState<RedisTool.RedisBatchTargetResult[]>([]);
	const [mismatches, setMismatches] = useState<RedisTool.RedisBatchMismatch[]>([]);
	const [mismatchOpen, setMismatchOpen] = useState(false);
	const [forceResults, setForceResults] = useState<RedisTool.RedisBatchForceResult["results"]>([]);

	const runUnlocked = useCallback(
		async (action: () => void | Promise<void>) => {
			if (withVaultUnlock) await withVaultUnlock(action);
			else await action();
		},
		[withVaultUnlock]
	);

	useEffect(() => {
		if (!open) return;
		setTargets((prev) => {
			if (prev.length > 0) return prev;
			const conn = connections.find((c) => c.id === defaultConnectionId);
			if (!conn) return prev;
			return [{connectionId: conn.id, db: defaultDb(conn, selectedDbPreferences)}];
		});
	}, [open, connections, defaultConnectionId, selectedDbPreferences]);

	useEffect(() => {
		if (open) return;
		setDeletes([]);
		setDeleteDraft("");
		setWriteRows([]);
		writeIdRef.current = 1;
		lastWritesRef.current = [];
		setResults([]);
		setMismatches([]);
		setMismatchOpen(false);
		setForceResults([]);
	}, [open]);

	const checkedLeafKeys = collectLeafRedisKeysFromChecked(checkedKeys);

	const selectedConnectionIds = targets.map((t) => t.connectionId);

	const setSelectedConnectionIds = (ids: string[]) => {
		setTargets((prev) => {
			const prevMap = new Map(prev.map((t) => [t.connectionId, t]));
			return ids.map((id) => {
				const existing = prevMap.get(id);
				if (existing) return existing;
				const conn = connections.find((c) => c.id === id);
				return {
					connectionId: id,
					db: conn ? defaultDb(conn, selectedDbPreferences) : 0
				};
			});
		});
	};

	const addCheckedDeletes = () => {
		if (checkedLeafKeys.length === 0) {
			message.warning("请先在 Keys 树勾选要删除的 key");
			return;
		}
		setDeletes((prev) => mergeRedisBatchDeletes(prev, checkedLeafKeys));
		message.success(`已加入 ${checkedLeafKeys.length} 个 key`);
	};

	const addDeleteDraft = () => {
		if (!deleteDraft.trim()) return;
		setDeletes((prev) => commitRedisBatchDeleteDraft(prev, deleteDraft));
		setDeleteDraft("");
	};

	const addWriteRow = () => {
		const id = writeIdRef.current++;
		setWriteRows((prev) => [...prev, {id, key: "", type: "string", value: ""}]);
	};

	const patchWriteRow = (id: number, patch: Partial<WriteRow>) => {
		setWriteRows((prev) => prev.map((row) => (row.id === id ? {...row, ...patch} : row)));
	};

	const executeBatch = async (body: RedisTool.RedisBatchRequest) => {
		await runUnlocked(async () => {
			setRunning(true);
			try {
				const res = await redis.runBatch(body);
				if (res.code !== 200 || !res.result) {
					message.error(res.message);
					return;
				}
				lastWritesRef.current = body.writes;
				setResults(res.result.results);
				setMismatches(res.result.mismatches);
				setForceResults([]);
				onDone?.({results: res.result.results});
				if (res.result.mismatches.length > 0) setMismatchOpen(true);
			} finally {
				setRunning(false);
			}
		});
	};

	const handleExecute = () => {
		const nextDeletes = commitRedisBatchDeleteDraft(deletes, deleteDraft);
		if (nextDeletes !== deletes) {
			setDeletes(nextDeletes);
			setDeleteDraft("");
		}
		const parsed = parseRedisBatchWriteRows(
			omitBlankRedisBatchWriteRows(
				writeRows.map((row) => ({
					key: row.key,
					type: row.type,
					value: row.value,
					...(row.ttl !== undefined ? {ttl: row.ttl} : {})
				}))
			)
		);
		if (!parsed.ok) {
			message.error("写入值必须是合法 JSON");
			return;
		}
		const body: RedisTool.RedisBatchRequest = {
			targets,
			deletes: nextDeletes,
			writes: parsed.writes
		};
		try {
			validateRedisBatchRequest(body);
		} catch (e) {
			message.error(e instanceof Error ? e.message : String(e));
			return;
		}
		Modal.confirm({
			title: `目标 ${body.targets.length}、删除 ${body.deletes.length}、写入 ${body.writes.length}`,
			onOk: () => executeBatch(body)
		});
	};

	const handleForce = async () => {
		const items = mapMismatchesToForceItems(mismatches, lastWritesRef.current);
		await runUnlocked(async () => {
			setForceLoading(true);
			try {
				const res = await redis.forceBatch({items});
				if (res.code !== 200 || !res.result) {
					message.error(res.message);
					return;
				}
				setForceResults(res.result.results);
				setMismatchOpen(false);
				onDone?.({forceResults: res.result.results});
			} finally {
				setForceLoading(false);
			}
		});
	};

	return (
		<>
			<Drawer
				title="批量操作"
				open={open}
				onClose={onClose}
				width={840}
				className="redis-batch-drawer"
				footer={
					<Flex justify="flex-end" gap={8}>
						<Button onClick={onClose}>关闭</Button>
						<Button type="primary" disabled={running} loading={running} onClick={handleExecute}>
							执行
						</Button>
					</Flex>
				}
			>
				<Flex vertical gap={16}>
					<div>
						<Text strong>目标</Text>
						<Select
							mode="multiple"
							placeholder="选择连接"
							style={{width: "100%", marginTop: 8}}
							value={selectedConnectionIds}
							onChange={setSelectedConnectionIds}
							options={connections.map((c) => ({value: c.id, label: c.name}))}
						/>
						<Table
							size="small"
							pagination={false}
							style={{marginTop: 8}}
							rowKey="connectionId"
							dataSource={targets}
							columns={[
								{
									title: "连接",
									dataIndex: "connectionId",
									render: (id: string) => connections.find((c) => c.id === id)?.name ?? id
								},
								{
									title: "DB",
									dataIndex: "db",
									width: 140,
									render: (db: number, row: {connectionId: string; db: number}) => (
										<Select
											value={db}
											style={{width: "100%"}}
											options={dbSelectOptions(db)}
											onChange={(next) => {
												setTargets((prev) =>
													prev.map((t) => (t.connectionId === row.connectionId ? {...t, db: next} : t))
												);
											}}
										/>
									)
								}
							]}
						/>
					</div>

					<div>
						<Text strong>删除</Text>
						<Flex gap={8} style={{marginTop: 8}} wrap="wrap">
							<Input
								placeholder="输入要删除的 key"
								value={deleteDraft}
								onChange={(e) => setDeleteDraft(e.target.value)}
								onPressEnter={addDeleteDraft}
								style={{maxWidth: 280}}
							/>
							<Button onClick={addDeleteDraft}>添加到删除列表</Button>
							<Tooltip title={checkedLeafKeys.length === 0 ? "请先在 Keys 树勾选 key，再打开批量操作" : `加入当前勾选的 ${checkedLeafKeys.length} 个 key`}>
								<span>
									<Button disabled={checkedLeafKeys.length === 0} onClick={addCheckedDeletes}>
										将当前树勾选加入删除列表
										{checkedLeafKeys.length > 0 ? ` (${checkedLeafKeys.length})` : ""}
									</Button>
								</span>
							</Tooltip>
						</Flex>
						<Flex gap={8} wrap="wrap" style={{marginTop: 8}}>
							{deletes.map((key) => (
								<Tag
									key={key}
									closable
									onClose={() => setDeletes((prev) => prev.filter((k) => k !== key))}
								>
									{key}
								</Tag>
							))}
						</Flex>
					</div>

					<div>
						<Flex align="center" justify="space-between">
							<Text strong>写入</Text>
							<Button size="small" icon={<PlusOutlined />} onClick={addWriteRow}>
								增行
							</Button>
						</Flex>
						<Table
							size="small"
							pagination={false}
							style={{marginTop: 8}}
							rowKey="id"
							dataSource={writeRows}
							columns={[
								{
									title: "key",
									dataIndex: "key",
									width: 140,
									render: (value: string, row: WriteRow) => (
										<Input value={value} onChange={(e) => patchWriteRow(row.id, {key: e.target.value})} />
									)
								},
								{
									title: "type",
									dataIndex: "type",
									width: 110,
									render: (value: RedisTool.KeyType, row: WriteRow) => (
										<Select
											value={value}
											options={KEY_TYPE_OPTIONS}
											style={{width: "100%"}}
											onChange={(type) => patchWriteRow(row.id, {type})}
										/>
									)
								},
								{
									title: "value",
									dataIndex: "value",
									render: (value: string, row: WriteRow) => (
										<Input.TextArea
											rows={2}
											value={value}
											onChange={(e) => patchWriteRow(row.id, {value: e.target.value})}
										/>
									)
								},
								{
									title: "ttl",
									dataIndex: "ttl",
									width: 100,
									render: (value: number | undefined, row: WriteRow) => (
										<InputNumber
											min={0}
											style={{width: "100%"}}
											value={value}
											onChange={(ttl) =>
												patchWriteRow(row.id, {ttl: typeof ttl === "number" ? ttl : undefined})
											}
										/>
									)
								},
								{
									title: "",
									width: 48,
									render: (_: unknown, row: WriteRow) => (
										<Button
											type="text"
											danger
											icon={<MinusCircleOutlined />}
											onClick={() => setWriteRows((prev) => prev.filter((r) => r.id !== row.id))}
										/>
									)
								}
							]}
						/>
					</div>

					{results.length > 0 && (
						<div>
							<Text strong>结果</Text>
							<Space direction="vertical" style={{width: "100%", marginTop: 8}} size={8}>
								{results.map((row) => (
									<div key={`${row.connectionId}:${row.db}`}>
										<Text>
											{connections.find((c) => c.id === row.connectionId)?.name ?? row.connectionId}
											{" "}
											DB {row.db}：删除 {row.deleted.length} / 写入 {row.written.length} / 冲突跳过 {countMismatchesForTarget(mismatches, row.connectionId, row.db)}
										</Text>
										{row.errors.length > 0 && (
											<ul style={{margin: "4px 0 0", paddingLeft: 20}}>
												{row.errors.map((err, i) => (
													<li key={`${err.key}-${i}`}>
														<Text type="danger">
															{err.key ? `${err.key}: ` : ""}
															{err.message}
														</Text>
													</li>
												))}
											</ul>
										)}
									</div>
								))}
							</Space>
						</div>
					)}

					{forceResults.length > 0 && (
						<div>
							<Text strong>覆盖结果</Text>
							<Space direction="vertical" style={{width: "100%", marginTop: 8}} size={4}>
								{forceResults.map((row) => (
									<Text key={`${row.connectionId}:${row.db}:${row.key}`} type={row.ok ? undefined : "danger"}>
										{connections.find((c) => c.id === row.connectionId)?.name ?? row.connectionId}
										{" "}
										DB {row.db} {row.key}: {row.ok ? "ok" : row.message ?? "失败"}
									</Text>
								))}
							</Space>
						</div>
					)}
				</Flex>
			</Drawer>

			<RedisTypeMismatchModal
				open={mismatchOpen}
				connections={connections}
				mismatches={mismatches}
				confirmLoading={forceLoading}
				onCancel={() => setMismatchOpen(false)}
				onConfirm={() => void handleForce()}
			/>
		</>
	);
}
