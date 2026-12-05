import {useMemo, useState} from "react";
import {Alert, Button, Flex, Input, Pagination, Tabs, Tag, Tooltip, Typography} from "antd";
import {databaseQueryPageSize, type DatabaseCell, type DatabaseQueryResult, type DatabaseResultSet} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import DatabaseGrid from "./DatabaseGrid.tsx";

type Page = {page: number; rows: DatabaseCell[][]; truncated?: boolean};
type DiscoveredPages = {count: number; hasNext: boolean};
type QueryRow = {index: number; cells: DatabaseCell[]};
type ChangePage = (page: number, fetchNext?: boolean) => void;

// Ant Design's numbered pagination shows the first, last, current and up to four neighboring pages.
const unfoldedPageCount = 7;

function QueryPagination({page, confirmedPages, automatic, canFetchNext, busy, onPage}: {
	page: number; confirmedPages: number; automatic: boolean; canFetchNext: boolean; busy: boolean; onPage: ChangePage;
}) {
	const [jump, setJump] = useState("");
	const target = /^\d+$/.test(jump.trim()) ? Number(jump) : 0;
	const valid = target >= 1 && target <= confirmedPages;
	const submit = () => {
		if (!valid || busy) return;
		onPage(target);
		setJump("");
	};
	return <Flex gap={6} align="center" wrap>
		{automatic && <Button size="small" disabled={busy || page === 1} onClick={() => onPage(page - 1)}>上一页</Button>}
		<Pagination size="small" className={automatic ? "database-query-page-numbers" : undefined}
			current={page} pageSize={1} total={confirmedPages} disabled={busy} showSizeChanger={false}
			onChange={(next) => onPage(next)} />
		{automatic && <Button size="small" disabled={busy || (page >= confirmedPages && !canFetchNext)}
			onClick={() => onPage(page + 1, true)}>下一页</Button>}
		{confirmedPages > unfoldedPageCount && <Flex gap={4} align="center">
			<Input className="database-query-page-jump" size="small" aria-label="跳转页码" inputMode="numeric"
				placeholder={`1–${confirmedPages}`} value={jump} disabled={busy} aria-invalid={Boolean(jump) && !valid}
				onChange={(event) => setJump(event.target.value)} onPressEnter={submit} />
			<Button size="small" disabled={busy || !valid} onClick={submit}>跳转</Button>
		</Flex>}
	</Flex>;
}

function QueryRows({item, current, confirmedPages, canFetchNext, busy, error, onPage}: {
	item: DatabaseResultSet; current?: Page; confirmedPages: number; canFetchNext: boolean;
	busy: boolean; error?: string; onPage: ChangePage;
}) {
	const columns = useMemo(() => (item.columns ?? []).map((name, column) => ({
		title: name, key: column, render: (_: unknown, {cells}: QueryRow) => {
			const value = cells[column];
			return value == null ? <Typography.Text type="secondary">NULL</Typography.Text>
				: <span className="database-cell">{typeof value === "string" ? value
					: value.kind === "binary" ? `二进制 · ${value.bytes} B` : value.text + "…"}</span>;
		}
	})), [item.columns]);
	const page = current?.page ?? 1;
	const visible = current?.rows ?? item.rows ?? [];
	const rows = visible.map((cells, index) => ({cells, index: (page - 1) * databaseQueryPageSize + index}));
	const total = item.rowCount ?? item.rows?.length ?? 0;
	const automatic = item.hasNext !== undefined;

	return <>
		{(current?.truncated ?? item.truncated) && <Alert type="info" title="结果读取中断或超出缓存上限，当前显示已保存的部分" />}
		{error && <Alert showIcon type="error" title={error} />}
		<DatabaseGrid<QueryRow> key={page} fillHeight rowKey="index" loading={busy} dataSource={rows} columns={columns} />
		<Flex className="database-table-footer database-query-pagination" align="center" justify="space-between" gap={8} wrap>
			<Typography.Text type="secondary">{automatic ? `本页 ${rows.length.toLocaleString()} 行`
				: `${item.autoLimit === undefined ? "共" : "已返回"} ${total.toLocaleString()} 行`}</Typography.Text>
			<QueryPagination page={page} confirmedPages={confirmedPages} automatic={automatic}
				canFetchNext={canFetchNext} busy={busy} onPage={onPage} />
		</Flex>
	</>;
}

export default function DatabaseConsoleResults({result, connectionId, session, busy, onBusyChange, onPendingChange}: {
	result: DatabaseQueryResult; connectionId: string; session: string; busy: boolean;
	onBusyChange: (busy: boolean) => void; onPendingChange: (pending: boolean) => void;
}) {
	const [activeIndex, setActiveIndex] = useState(0);
	const [pages, setPages] = useState<Partial<Record<number, Page>>>({});
	const [discoveries, setDiscoveries] = useState<Partial<Record<number, DiscoveredPages>>>({});
	const [pageError, setPageError] = useState<{index: number; message: string}>();
	const item = result.results[activeIndex];
	if (!item) return <Typography.Text className="database-console-timing" type="secondary">没有可执行的 SQL</Typography.Text>;
	const current = pages[activeIndex];
	const currentPage = current?.page ?? 1;
	const automatic = item.hasNext !== undefined;
	const discovered = discoveries[activeIndex] ?? {count: 1, hasNext: item.hasNext ?? false};
	const confirmedPages = automatic ? discovered.count
		: Math.max(1, Math.ceil((item.rowCount ?? item.rows?.length ?? 0) / databaseQueryPageSize));
	const canFetchNext = automatic && discovered.hasNext && currentPage === confirmedPages;
	const loadPage = async (page: number, fetchNext = false) => {
		if (busy || !Number.isInteger(page) || page < 1 || page === currentPage) return;
		if (page > confirmedPages && !(fetchNext && canFetchNext && page === confirmedPages + 1)) return;
		setPageError(undefined);
		if (page === 1) {
			setPages((previous) => ({...previous, [activeIndex]: undefined}));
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
			const next: Page = {page, rows: data.rows};
			if ("hasNext" in data) {
				next.truncated = data.truncated;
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
			setPages((previous) => ({...previous, [activeIndex]: next}));
		} finally {
			onBusyChange(false);
		}
	};

	return <>
		<Flex className="database-console-timing" align="center" gap={8}>
			<Typography.Text type="secondary">{result.elapsedMs} ms</Typography.Text>
			{item.autoLimit !== undefined && <Tag>自动 LIMIT {item.autoLimit}</Tag>}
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
				: item.columns ? <QueryRows key={activeIndex} item={item} current={current} busy={busy}
					confirmedPages={confirmedPages} canFetchNext={canFetchNext}
					error={pageError?.index === activeIndex ? pageError.message : undefined} onPage={(page, fetchNext) => void loadPage(page, fetchNext)} />
					: <Typography.Text className="database-console-timing">{item.affectedRows ?? 0} 行受影响 {item.message}</Typography.Text>}
		</section>
	</>;
}
