import {useCallback, useEffect, useRef, useLayoutEffect, useMemo, useState} from "react";
import {Alert, App, Flex, Tabs, Tag, Tooltip, Typography} from "antd";
import {databaseQueryPageSize, type DatabaseAutomaticQueryPage, type DatabaseCell, type DatabaseCellEditsResult, type DatabaseQueryRefresh, type DatabaseQueryReplay, type DatabaseQueryResult, type DatabaseResultSet} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import {createGridDraftHistory, type GridDraftHistory} from "../utils/databaseGridDraftHistory.ts";
import type {DatabaseRowActions} from "./DatabaseRowActions.tsx";
import DatabaseGrid from "./DatabaseGrid.tsx";
import DatabaseDdlCode from "./DatabaseDdlCode.tsx";
import DatabaseFieldDdl from "./DatabaseFieldDdl.tsx";
import type {DatabaseGridEditing, DatabaseGridRefresh} from "./DatabaseGridToolbar.tsx";
import type {DatabaseExportTarget} from "../http/databaseExport.ts";
import {queryExportName} from "./databaseQueryExportName.ts";
import type {LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import DatabasePagination, {type RowCountControl} from "./DatabasePagination.tsx";
import {databaseCellSingleLine, databaseCellText} from "./databaseColumnFilter.tsx";
import {pageColumnTypes, resultMemories, savedRows, type AppliedEdits, type QueryRow, type ResultMemory} from "./databaseResultMemory.ts";
import type {GridDraftHistoryControl} from "./useDatabaseGridEdits.ts";

type Page = {rowSource?: DatabaseResultSet["rowSource"]; page: number; rows: DatabaseCell[][]; editIds?: (string | null)[]; truncated?: boolean; readOnly?: boolean;
	columnTypes?: string[]; editColumnTypes?: DatabaseResultSet["editColumnTypes"]; updateDeniedColumns?: number[]};
type DiscoveredPages = {count: number; hasNext: boolean};

type ChangePage = (page: number, fetchNext?: boolean) => void;
const emptyDraftHistory = createGridDraftHistory();

function QueryRows({count, memory, item, connectionId, connectionName, session, current, confirmedPages, canFetchNext, busy, onPage, loadCellText, editing, applied, draftHistory, refresh, rowActions, exportTarget}: {
	count?: RowCountControl;
	memory: ResultMemory; item: DatabaseResultSet; current?: Page; confirmedPages: number; canFetchNext: boolean;
	connectionId: string; connectionName: string; session: string;
	busy: boolean; onPage: ChangePage;
	loadCellText: LoadDatabaseCellText; editing?: DatabaseGridEditing; applied: AppliedEdits; draftHistory: GridDraftHistoryControl;
	refresh: DatabaseGridRefresh; rowActions?: DatabaseRowActions; exportTarget?: DatabaseExportTarget;
}) {
	const types = current?.columnTypes ?? item.columnTypes;
	const editTypes = current?.editColumnTypes ?? item.editColumnTypes;
	const columns = useMemo(() => (item.columns ?? []).map((name, column) => {
		const source = item.columnSources?.[column];
		const title = source ? <DatabaseFieldDdl name={name} connectionId={connectionId} connectionName={connectionName} source={source} session={session} />
			: source === null ? <Tooltip title="无对应字段定义"><span>{name}</span></Tooltip> : name;
		return {
			mysqlType: types?.[column] ?? editTypes?.[column]?.dataType,
			filterName: name, title, key: column, render: (_: unknown, {cells}: QueryRow) => {
				const value = cells[column];
				const text = databaseCellText(value);
				return value == null ? <Typography.Text type="secondary">NULL</Typography.Text>
					: <span className="database-cell">{databaseCellSingleLine(text)}</span>;
			}
		};
	}), [item.columns, item.columnSources, types, editTypes, connectionId, connectionName, session]);
	const page = current?.page ?? item.restoredPage ?? 1;
	const visible = current?.rows ?? item.rows;
	const editIds = current ? current.editIds : item.editIds;
	const rowSource = current ? current.rowSource : item.rowSource;
	const keyIndexes = useMemo(() => rowSource?.schema.primaryKey.map(key =>
		rowSource.schema.columns.findIndex(column => column.name === key)), [rowSource]);
	const source = current ?? item;
	const rows = useMemo(() => savedRows(memory, source, applied) ?? (visible ?? []).map((cells, index) => {
		const editId = editIds?.[index] ?? undefined;
		const edit = editId ? applied.get(editId) : undefined;
		const key = editId && edit === undefined && keyIndexes?.map(position => cells[position]);
		return {
			cells: edit ? cells.map((cell, column) => edit.has(column) ? edit.get(column)! : cell) : cells,
			key: key && key.length && key.every(value => typeof value === "string") ? key : undefined,
			index: (page - 1) * databaseQueryPageSize + index,
			editId: edit === undefined ? editId : undefined,
		};
	}), [memory, source, page, visible, editIds, applied, keyIndexes]);
	useLayoutEffect(() => {
		memory.snapshot = {source, applied, rows};
	}, [memory, source, applied, rows]);
	const total = item.rowCount ?? item.rows?.length ?? 0;
	const automatic = item.hasNext !== undefined;

	return <>
		{(current?.truncated ?? item.truncated) && <Alert type="info" title="结果读取中断或超出缓存上限，当前显示已保存的部分" />}
		<DatabaseGrid<QueryRow> memory={memory} rowSource={rowSource} rowActions={rowActions} page={page} rowKey="index" loading={busy && !refresh.loading && !count?.task} dataSource={rows} columns={columns} loadCellText={loadCellText}
			editing={editing} draftHistory={draftHistory} updateDeniedColumns={current ? current.updateDeniedColumns : item.updateDeniedColumns}
			exportTarget={exportTarget} refresh={refresh}
			resultCount={count?.total ?? (automatic || item.restoredPage || item.autoLimit !== undefined || item.truncated ? undefined : total)}
			pager={item.restoredPage ? <Typography.Text type="secondary">第 {page} 页</Typography.Text> : <DatabasePagination count={count} page={page} confirmedPages={confirmedPages}
				canFetchNext={automatic && count?.total === undefined ? canFetchNext : undefined} busy={busy} onPage={onPage} />} />
	</>;
}

export default function DatabaseConsoleResults({countTask, result, connectionId, connectionName, session, busy, onBusyChange, onPendingChange, onRefreshed, onReplay}: {
	countTask?: RowCountControl["task"];
	result: DatabaseQueryResult; connectionId: string; connectionName: string; session: string; busy: boolean;
	onRefreshed: () => void;
	onReplay: <K extends "page" | "refresh">(kind: K, input: DatabaseQueryReplay, statement: number) =>
		Promise<(K extends "page" ? DatabaseAutomaticQueryPage : DatabaseQueryRefresh) | undefined>;
	onBusyChange: (busy: boolean) => void; onPendingChange: (pending: boolean) => void;
}) {
	const {modal, notification, message} = App.useApp();
	// DatabaseQueryConsole keys this component by batchId. A new run starts empty.
	const [memories] = useState(() => resultMemories(result.results));
	const [activeIndex, setActiveIndex] = useState(0);
	const [refreshed, setRefreshed] = useState<Partial<Record<number, DatabaseQueryRefresh>>>({});
	const [refreshingIndex, setRefreshingIndex] = useState<number>();
	const [applied, setApplied] = useState<AppliedEdits>(() => new Map());
	const [pages, setPages] = useState<Partial<Record<number, Page>>>({});
	const [histories, setHistories] = useState<Partial<Record<number, GridDraftHistory>>>({});
	const [discoveries, setDiscoveries] = useState<Partial<Record<number, DiscoveredPages>>>({});
	const [totals, setTotals] = useState<Partial<Record<number, number>>>({});
	const attempted = useRef(new Set<number>());
	const total = totals[activeIndex];
	const noticeKey = `query-result-${result.batchId}-${activeIndex}`;
	const showError = (title: string, description: string) =>
		notification.error({key: noticeKey, placement: "topRight", title, description});
	const loadCellText = useCallback((id: string, signal: AbortSignal) =>
		manager.cellText(connectionId, id, session, signal), [connectionId, session]);
	const activeRefresh = refreshed[activeIndex];
	const item = activeRefresh?.result ?? result.results[activeIndex];
	const exportName = useMemo(() => item && queryExportName(item), [item]);
	// Count a manual window once when first displayed. Recounts are always explicit.
	useEffect(() => {
		if (!busy && item?.countable && item.hasNext !== undefined && item.autoLimit === undefined &&
			item.refreshable && !attempted.current.has(activeIndex)) void countRows();
	});
	if (!item) return <Typography.Text className="database-console-timing" type="secondary">没有可执行的 SQL</Typography.Text>;
	const current = pages[activeIndex];
	const currentPage = current?.page ?? 1;
	const automatic = item.hasNext !== undefined;
	const discovered = discoveries[activeIndex] ?? {count: 1, hasNext: item.hasNext ?? false};
	const confirmedPages = total !== undefined ? Math.max(1, Math.ceil(total / databaseQueryPageSize)) : automatic ? discovered.count
		: Math.max(1, Math.ceil((item.rowCount ?? item.rows?.length ?? 0) / databaseQueryPageSize));
	const canFetchNext = total === undefined && automatic && discovered.hasNext && currentPage === confirmedPages;
	const draftHistory: GridDraftHistoryControl = {
		value: histories[activeIndex] ?? emptyDraftHistory,
		update: (action) => setHistories((previous) => {
			const history = previous[activeIndex] ?? emptyDraftHistory;
			const next = typeof action === "function" ? action(history) : action;
			return next === history ? previous : {...previous, [activeIndex]: next};
		}),
	};
	const setResultPage = (next?: Page) => {
		setPages((previous) => ({...previous, [activeIndex]: next}));
		setHistories((previous) => ({...previous, [activeIndex]: undefined}));
	};
	const editTypes = automatic && current ? current.editColumnTypes : item.editColumnTypes;
	const readOnly = current?.readOnly ?? item.readOnly ?? result.readOnly;
	const editing = readOnly || !editTypes ? undefined : {
		connectionId, session,
		column: (index: number) => editTypes[index],
		onBusyChange,
		onApplied: (response: DatabaseCellEditsResult) => {
			onPendingChange(response.pendingTransaction);
			// Keep the query snapshot intact while the transaction can still be rolled back.
			setApplied((previous) => {
				const next = new Map(previous);
				for (const {editId, changes} of response.rows) {
					next.set(editId, response.pendingTransaction ? null : new Map(changes.map(({column, cell}) => [column, cell])));
				}
				return next;
			});
		},
	};
	// Replay the selected result, even if the editor or selected database has since changed.
	const replay = item.refreshable && item.sql && item.replayToken
		? {session, index: activeIndex, sql: item.sql, replayToken: item.replayToken} : undefined;
	async function countRows() {
		if (!replay || busy || !item.countable) return;
		attempted.current.add(activeIndex);
		const data = await onReplay("page", {...replay, page:currentPage, countOnly:true}, item.statement);
		if (data?.totalRows === undefined) return;
		setTotals(previous => ({...previous,[activeIndex]:data.totalRows}));
		onPendingChange(data.pendingTransaction);
	}
	const refreshResult = async (targetPage = currentPage) => {
		if (busy || !replay) return;
		onBusyChange(true);
		setRefreshingIndex(activeIndex);
		try {
			const response = await onReplay("refresh", {...replay, page: targetPage}, item.statement);
			if (!response) return;
			notification.destroy(noticeKey);
			const {result: data, page} = response;
			attempted.current.delete(activeIndex);
			setTotals(previous => ({...previous,[activeIndex]:undefined}));
			setRefreshed((previous) => ({...previous, [activeIndex]: response}));
			setResultPage({page, rowSource: data.rowSource, rows: data.rows ?? [], editIds: data.editIds, readOnly: data.readOnly,
				truncated: data.truncated, columnTypes: data.columnTypes, editColumnTypes: data.editColumnTypes, updateDeniedColumns: data.updateDeniedColumns});
			if (data.hasNext !== undefined) {
				const hasNext = data.hasNext;
				setDiscoveries((previous) => ({...previous, [activeIndex]: {count: page, hasNext}}));
			}
			onPendingChange(response.pendingTransaction);
			onRefreshed();
		} finally {
			setRefreshingIndex(undefined);
			onBusyChange(false);
		}
	};
	const source = current ? current.rowSource : item.rowSource;
	const afterMutation = async (editId: string, pending: boolean, operation: string) => {
		onPendingChange(pending);
		// A consumed snapshot cannot be reused if the subsequent refresh fails.
		setApplied(previous => new Map(previous).set(editId, null));
		if (pending) {
			void message.success(operation + "已加入事务，提交或回滚后请刷新结果");
			return;
		}
		void message.success("已" + operation + "记录");
		await refreshResult();
	};
	const rowActions: DatabaseRowActions | undefined = !readOnly && source && replay && (current ? current.editIds : item.editIds)?.some(Boolean) ? {
		onBusyChange,
		async onSave(row, fields) {
			if (!row.editId) return "记录已过期，请刷新结果";
			const changes = fields.map(field => ({
				column: source.schema.columns.findIndex(column => column.name === field.column), value: field.value
			}));
			const response = await manager.applyCellEdits(connectionId, {session, rows: [{editId: row.editId, changes}]});
			if (!response.success) return response.message;
			await afterMutation(row.editId, response.result.pendingTransaction, "修改");
		},
		async onDelete(row) {
			if (!row.editId) return;
			const response = await manager.deleteQueryRow(connectionId, session, row.editId);
			if (!response.success) return showError("删除失败", response.message);
			await afterMutation(row.editId, response.result.pendingTransaction, "删除");
		}
	} : undefined;
	const requestRefresh = () => {
		if (!draftHistory.value.drafts.size) {
			void refreshResult();
			return;
		}
		modal.confirm({
			title: "放弃暂存修改并刷新结果？",
			okText: "刷新结果", cancelText: "取消",
			onOk: () => refreshResult()
		});
	};
	const loadPage = async (page: number, fetchNext = false) => {
		if (busy || !Number.isInteger(page) || page < 1 || page === currentPage) return;
		if (page > confirmedPages && !(fetchNext && canFetchNext && page === confirmedPages + 1)) return;
		// Non-paged results still use the original refresh endpoint.
		if (replay && !automatic) return refreshResult(page);
		if (!replay && page === 1 && !activeRefresh) {
			setResultPage();
			return;
		}
		onBusyChange(true);
		try {
			let data;
			if (automatic && replay) {
				data = await onReplay("page", {...replay, page}, item.statement);
				if (!data) return;
			} else {
				const response = await manager.queryPage(connectionId, session, result.batchId, activeIndex, page, databaseQueryPageSize);
				if (!response.success) return showError("翻页失败", response.message);
				data = response.result;
			}
			const next: Page = {page, rows: data.rows, columnTypes: pageColumnTypes(data, current?.columnTypes, item.columnTypes), editIds: data.editIds,
				readOnly: data.readOnly, updateDeniedColumns: data.updateDeniedColumns};
			if ("hasNext" in data) {
				next.rowSource = data.rowSource;
				next.truncated = data.truncated;
				next.editColumnTypes = data.editColumnTypes;
				onPendingChange(data.pendingTransaction);
				onRefreshed();
				// A new query can see a changed SELECT * projection after a schema update.
				if (data.rows.length && (data.columns.length !== item.columns?.length ||
					data.columns.some((column, index) => column !== item.columns?.[index]))) {
					showError("翻页失败", "查询结果列已变化，请刷新结果后再翻页");
					return;
				}
				if (page > confirmedPages) {
					const hasRows = data.rows.length > 0;
					setDiscoveries((previous) => ({...previous, [activeIndex]: {
						count: hasRows ? page : confirmedPages, hasNext: hasRows && data.hasNext
					}}));
					if (!hasRows) {
						if (data.truncated) showError("翻页失败", "下一页结果超出缓存上限");
						return;
					}
				}
			}
			notification.destroy(noticeKey);
			setResultPage(next);
		} finally {
			onBusyChange(false);
		}
	};

	return <>
		{(replay || item.autoLimit !== undefined) && <Flex className="database-console-timing" align="center" gap={8}>
			<Typography.Text type="secondary" title={activeRefresh ? "刷新耗时" : "批次执行耗时"}>{activeRefresh?.elapsedMs ?? result.elapsedMs} ms</Typography.Text>
			{item.autoLimit !== undefined && <Tag>自动 LIMIT {item.autoLimit}</Tag>}
		</Flex>}
		<Tabs className="database-console-results" activeKey={String(activeIndex)} onChange={(key) => setActiveIndex(Number(key))}
			items={result.results.map((initial, index) => {
				const entry = refreshed[index]?.result ?? initial;
				const number = entry.part > 1 ? `${entry.statement}.${entry.part}` : String(entry.statement);
				const text = entry.error ? `语句 ${number} · 失败`
					: `${entry.columns ? "结果" : "语句"} ${number} · ${entry.summary}`;
					const preview = entry.sql ? <DatabaseDdlCode className="database-query-sql-preview" value={entry.sql} /> : entry.summary;
					return {key: String(index), label: <Tooltip title={preview} styles={{root: {maxWidth: "min(680px, 90vw)"}}}>
					<span className="database-query-result-label">{text}</span>
				</Tooltip>};
			})} />
		<section className="database-result-set" aria-label={`语句 ${item.statement} 的结果`}>
			{item.error ? <Alert type="error" showIcon title={`第 ${item.statement} 条语句执行失败`} description={item.error} />
				: item.columns ? <QueryRows key={activeIndex} memory={memories[activeIndex]} item={item} connectionId={connectionId} connectionName={connectionName}
					count={replay && item.countable ? {total, start:countRows, task:countTask?.index === activeIndex ? countTask : undefined} : undefined}
					session={session} current={current} busy={busy} loadCellText={loadCellText}
					exportTarget={replay && {connectionId, exportLayout:item.exportLayout, name: exportName,
						manualLimit: item.autoLimit === undefined, input: {source: "query", batchId: result.batchId, ...replay}}}
					confirmedPages={confirmedPages} canFetchNext={canFetchNext} editing={editing} rowActions={rowActions} applied={applied} draftHistory={draftHistory}
					refresh={{enabled: Boolean(replay), loading: refreshingIndex === activeIndex, onRefresh: requestRefresh}}
					onPage={(page, fetchNext) => void loadPage(page, fetchNext)} />
					: <Typography.Text className="database-console-timing">{item.affectedRows ?? 0} 行受影响 {item.message}</Typography.Text>}
		</section>
	</>;
}
