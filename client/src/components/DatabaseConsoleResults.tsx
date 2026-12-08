import {useCallback, useMemo, useState} from "react";
import {Alert, Flex, Tabs, Tag, Tooltip, Typography} from "antd";
import {databaseQueryPageSize, type DatabaseCell, type DatabaseCellEditsResult, type DatabaseQueryResult, type DatabaseResultSet} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import {createGridDraftHistory, type GridDraftHistory} from "../utils/databaseGridDraftHistory.ts";
import DatabaseGrid from "./DatabaseGrid.tsx";
import type {DatabaseGridEditing} from "./DatabaseGridToolbar.tsx";
import type {LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import DatabasePagination from "./DatabasePagination.tsx";
import {databaseCellSingleLine, databaseCellText} from "./databaseColumnFilter.tsx";
import type {GridDraftHistoryControl} from "./useDatabaseGridEdits.ts";

type Page = {page: number; rows: DatabaseCell[][]; editIds?: (string | null)[]; truncated?: boolean; readOnly?: boolean;
	editColumnTypes?: DatabaseResultSet["editColumnTypes"]; updateDeniedColumns?: number[]};
type DiscoveredPages = {count: number; hasNext: boolean};
type QueryRow = {index: number; cells: DatabaseCell[]; editId?: string};
type AppliedEdits = ReadonlyMap<string, ReadonlyMap<number, DatabaseCell> | null>;
type ChangePage = (page: number, fetchNext?: boolean) => void;
const emptyDraftHistory = createGridDraftHistory();

function QueryRows({item, current, confirmedPages, canFetchNext, busy, error, onPage, loadCellText, editing, applied, draftHistory}: {
	item: DatabaseResultSet; current?: Page; confirmedPages: number; canFetchNext: boolean;
	busy: boolean; error?: string; onPage: ChangePage;
	loadCellText: LoadDatabaseCellText; editing?: DatabaseGridEditing; applied: AppliedEdits; draftHistory: GridDraftHistoryControl;
}) {
	const columns = useMemo(() => (item.columns ?? []).map((name, column) => ({
		filterName: name,
		title: name, key: column, render: (_: unknown, {cells}: QueryRow) => {
			const value = cells[column];
			const text = databaseCellText(value);
			return value == null ? <Typography.Text type="secondary">NULL</Typography.Text>
				: <span className="database-cell">{databaseCellSingleLine(text)}</span>;
		}
	})), [item.columns]);
	const page = current?.page ?? 1;
	const visible = current?.rows ?? item.rows;
	const editIds = current ? current.editIds : item.editIds;
	const rows = useMemo(() => (visible ?? []).map((cells, index) => {
		const editId = editIds?.[index] ?? undefined;
		const edit = editId ? applied.get(editId) : undefined;
		return {
			cells: edit ? cells.map((cell, column) => edit.has(column) ? edit.get(column)! : cell) : cells,
			index: (page - 1) * databaseQueryPageSize + index,
			editId: edit === undefined ? editId : undefined,
		};
	}), [page, visible, editIds, applied]);
	const total = item.rowCount ?? item.rows?.length ?? 0;
	const automatic = item.hasNext !== undefined;

	return <>
		{(current?.truncated ?? item.truncated) && <Alert type="info" title="结果读取中断或超出缓存上限，当前显示已保存的部分" />}
		{error && <Alert showIcon type="error" title={error} />}
		<DatabaseGrid<QueryRow> page={page} rowKey="index" loading={busy} dataSource={rows} columns={columns} loadCellText={loadCellText}
			editing={editing} draftHistory={draftHistory} updateDeniedColumns={current ? current.updateDeniedColumns : item.updateDeniedColumns}
			exportName={`查询结果-${item.statement}`} />
		<Flex className="database-table-footer database-query-pagination" align="center" justify="space-between" gap={8} wrap>
			<Typography.Text type="secondary">{automatic ? `本页 ${rows.length.toLocaleString()} 行`
				: `${item.autoLimit === undefined ? "共" : "已返回"} ${total.toLocaleString()} 行`}</Typography.Text>
			<DatabasePagination page={page} confirmedPages={confirmedPages}
				canFetchNext={automatic ? canFetchNext : undefined} busy={busy} onPage={onPage} />
		</Flex>
	</>;
}

export default function DatabaseConsoleResults({result, connectionId, session, busy, onBusyChange, onPendingChange}: {
	result: DatabaseQueryResult; connectionId: string; session: string; busy: boolean;
	onBusyChange: (busy: boolean) => void; onPendingChange: (pending: boolean) => void;
}) {
	const [activeIndex, setActiveIndex] = useState(0);
	const [applied, setApplied] = useState<AppliedEdits>(() => new Map());
	const [pages, setPages] = useState<Partial<Record<number, Page>>>({});
	const [histories, setHistories] = useState<Partial<Record<number, GridDraftHistory>>>({});
	const [discoveries, setDiscoveries] = useState<Partial<Record<number, DiscoveredPages>>>({});
	const [pageError, setPageError] = useState<{index: number; message: string}>();
	const loadCellText = useCallback((id: string, signal: AbortSignal) =>
		manager.cellText(connectionId, id, session, signal), [connectionId, session]);
	const item = result.results[activeIndex];
	if (!item) return <Typography.Text className="database-console-timing" type="secondary">没有可执行的 SQL</Typography.Text>;
	const current = pages[activeIndex];
	const currentPage = current?.page ?? 1;
	const automatic = item.hasNext !== undefined;
	const discovered = discoveries[activeIndex] ?? {count: 1, hasNext: item.hasNext ?? false};
	const confirmedPages = automatic ? discovered.count
		: Math.max(1, Math.ceil((item.rowCount ?? item.rows?.length ?? 0) / databaseQueryPageSize));
	const canFetchNext = automatic && discovered.hasNext && currentPage === confirmedPages;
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
	const loadPage = async (page: number, fetchNext = false) => {
		if (busy || !Number.isInteger(page) || page < 1 || page === currentPage) return;
		if (page > confirmedPages && !(fetchNext && canFetchNext && page === confirmedPages + 1)) return;
		setPageError(undefined);
		if (page === 1) {
			setResultPage();
			return;
		}
		onBusyChange(true);
		try {
			const response = automatic
				? await manager.automaticQueryPage(connectionId, session, result.batchId, activeIndex, page)
				: await manager.queryPage(connectionId, session, result.batchId, activeIndex, page, databaseQueryPageSize);
			if (!response.success) {
				setPageError({index: activeIndex, message: response.message});
				return;
			}
			const data = response.result;
			const next: Page = {page, rows: data.rows, editIds: data.editIds, readOnly: data.readOnly, updateDeniedColumns: data.updateDeniedColumns};
			if ("hasNext" in data) {
				next.truncated = data.truncated;
				next.editColumnTypes = data.editColumnTypes;
				onPendingChange(data.pendingTransaction);
				if (page > confirmedPages) {
					const hasRows = data.rows.length > 0;
					setDiscoveries((previous) => ({...previous, [activeIndex]: {
						count: hasRows ? page : confirmedPages, hasNext: hasRows && data.hasNext
					}}));
					if (!hasRows) {
						if (data.truncated) setPageError({index: activeIndex, message: "下一页结果超出缓存上限"});
						return;
					}
				}
			}
			setResultPage(next);
		} finally {
			onBusyChange(false);
		}
	};

	return <>
		<Flex className="database-console-timing" align="center" gap={8}>
			<Typography.Text type="secondary">{result.elapsedMs} ms</Typography.Text>
			{item.autoLimit !== undefined && <Tag>自动 LIMIT {item.autoLimit}</Tag>}
			{item.columns && readOnly && <Tag>只读</Tag>}
		</Flex>
		<Tabs className="database-console-results" activeKey={String(activeIndex)} onChange={(key) => setActiveIndex(Number(key))}
			items={result.results.map((entry, index) => {
				const number = entry.part > 1 ? `${entry.statement}.${entry.part}` : String(entry.statement);
				const text = entry.error ? `语句 ${number} · 失败`
					: `${entry.columns ? "结果" : "语句"} ${number} · ${entry.summary}`;
				return {key: String(index), label: <Tooltip title={entry.summary}>
					<span className="database-query-result-label">{text}</span>
				</Tooltip>};
			})} />
		<section className="database-result-set" aria-label={`语句 ${item.statement} 的结果`}>
			{item.error ? <Alert type="error" showIcon title={`第 ${item.statement} 条语句执行失败`} description={item.error} />
				: item.columns ? <QueryRows key={activeIndex} item={item} current={current} busy={busy} loadCellText={loadCellText}
					confirmedPages={confirmedPages} canFetchNext={canFetchNext} editing={editing} applied={applied} draftHistory={draftHistory}
					error={pageError?.index === activeIndex ? pageError.message : undefined} onPage={(page, fetchNext) => void loadPage(page, fetchNext)} />
					: <Typography.Text className="database-console-timing">{item.affectedRows ?? 0} 行受影响 {item.message}</Typography.Text>}
		</section>
	</>;
}
