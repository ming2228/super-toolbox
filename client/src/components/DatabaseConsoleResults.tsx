import {useEffect, useMemo, useState} from "react";
import {Alert, Flex, Pagination, Tabs, Tag, Tooltip, Typography} from "antd";
import {databaseQueryPageSize, type DatabaseCell, type DatabaseQueryResult, type DatabaseResultSet} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import DatabaseGrid from "./DatabaseGrid.tsx";

type Page = {page: number; size: number};
type QueryRow = {index: number; cells: DatabaseCell[]};

const firstPage: Page = {page: 1, size: databaseQueryPageSize};

function QueryRows({item, connectionId, session, batchId, index, pagination, onPage}: {
	item: DatabaseResultSet; connectionId: string; session: string; batchId: string; index: number;
	pagination: Page; onPage: (page: Page) => void;
}) {
	const {page, size} = pagination;
	const [remote, setRemote] = useState<{key: string; rows: DatabaseCell[][]; error?: string}>();
	const embedded = page === 1 && size === databaseQueryPageSize;
	const key = `${page}:${size}`;
	const current = remote?.key === key ? remote : undefined;

	useEffect(() => {
		if (embedded) return;
		let valid = true;
		void manager.queryPage(connectionId, session, batchId, index, page, size).then((response) => {
			if (!valid) return;
			setRemote(response.success ? {key, rows: response.result.rows} : {key, rows: [], error: response.message});
		});
		return () => {valid = false;};
	}, [connectionId, session, batchId, index, page, size, key, embedded]);

	const columns = useMemo(() => (item.columns ?? []).map((name, column) => ({
		title: name, key: column, render: (_: unknown, {cells}: QueryRow) => {
			const value = cells[column];
			return value == null ? <Typography.Text type="secondary">NULL</Typography.Text>
				: <span className="database-cell">{typeof value === "string" ? value
					: value.kind === "binary" ? `二进制 · ${value.bytes} B` : value.text + "…"}</span>;
		}
	})), [item.columns]);
	const visible = embedded ? item.rows ?? [] : current?.rows ?? [];
	const rows = visible.map((cells, index) => ({cells, index: (page - 1) * size + index}));
	const total = item.rowCount ?? item.rows?.length ?? 0;

	return <>
		{item.truncated && <Alert type="info" title="结果读取中断或超出缓存上限，当前显示已保存的部分" />}
		{!embedded && current?.error && <Alert showIcon type="error" title={current.error} />}
		<DatabaseGrid<QueryRow> fillHeight rowKey="index" loading={!embedded && !current} dataSource={rows} columns={columns} />
		<Flex className="database-table-footer database-query-pagination" align="center" justify="space-between" gap={8} wrap>
			<Typography.Text type="secondary">共 {total.toLocaleString()} 行</Typography.Text>
			<Pagination size="small" current={page} pageSize={size} total={total} showSizeChanger
				pageSizeOptions={[25, 50, 100]} onChange={(next, nextSize) => onPage({page: nextSize === size ? next : 1, size: nextSize})} />
		</Flex>
	</>;
}

export default function DatabaseConsoleResults({result, connectionId, session}: {
	result: DatabaseQueryResult; connectionId: string; session: string;
}) {
	const [activeIndex, setActiveIndex] = useState(0);
	const [pages, setPages] = useState<Record<number, Page>>({});
	const item = result.results[activeIndex];
	if (!item) return <Typography.Text className="database-console-timing" type="secondary">没有可执行的 SQL</Typography.Text>;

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
				: item.columns ? <QueryRows key={activeIndex} item={item} connectionId={connectionId} session={session} batchId={result.batchId}
					index={activeIndex} pagination={pages[activeIndex] ?? firstPage}
					onPage={(page) => setPages((current) => ({...current, [activeIndex]: page}))} />
					: <Typography.Text className="database-console-timing">{item.affectedRows ?? 0} 行受影响 {item.message}</Typography.Text>}
		</section>
	</>;
}
