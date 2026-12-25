import {useCallback, useEffect, useMemo, useState} from "react";
import {PlusOutlined, SearchOutlined} from "@ant-design/icons";
import {Alert, App, Button, Flex, Input, Select, Space, Spin, Tag, Typography} from "antd";
import {databaseQueryPageSize, type DatabaseCell, type DatabaseFieldValue, type DatabasePage,
	type DatabaseQuery, type DatabaseRow, type DatabaseTableSchema, type DatabaseTarget, type MysqlProfile} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import DatabaseGrid from "./DatabaseGrid.tsx";
import DatabaseRowEditor from "./DatabaseRowEditor.tsx";
import DatabaseFieldDdl from "./DatabaseFieldDdl.tsx";
import DatabasePagination from "./DatabasePagination.tsx";
import {databaseCellSingleLine, databaseCellText} from "./databaseColumnFilter.tsx";

type TableQuery = DatabaseQuery & {fallbackPage?: number};
type LoadedPage = {page: number; confirmedPages: number; result: DatabasePage; filter: Pick<DatabaseQuery, "filterColumn" | "filter">};

function display(value: DatabaseCell) {
	if (value === null) return <Typography.Text type="secondary">NULL</Typography.Text>;
	if (typeof value === "object" && value.kind === "binary") return <Typography.Text type="secondary">{value.bytes} B · 二进制</Typography.Text>;
	const text = databaseCellText(value);
	return <span className="database-cell">{databaseCellSingleLine(text)}</span>;
}

export default function DatabaseTableWorkspace({target: input, profile, session, revisionKey, onPending, onDdl}: {
	target: DatabaseTarget; profile: MysqlProfile; session: string; revisionKey: number;
	onPending: (pending: boolean) => void; onDdl: (target: DatabaseTarget) => void;
}) {
	const {message} = App.useApp();
	const {connectionId, database, table} = input;
	const target = useMemo(() => ({connectionId, database, table}), [connectionId, database, table]);
	const manual = profile.settings?.transaction === "manual";
	const scopedSession = manual ? session : undefined;
	const loadCellText = useCallback((id: string, signal: AbortSignal) =>
		manager.cellText(connectionId, id, session, signal), [connectionId, session]);
	const [schema, setSchema] = useState<DatabaseTableSchema>();
	const [schemaError, setSchemaError] = useState("");
	const [query, setQuery] = useState<TableQuery>({page: 1, size: databaseQueryPageSize});
	const [filter, setFilter] = useState("");
	const [column, setColumn] = useState<string>();
	const [loaded, setLoaded] = useState<LoadedPage>();
	const [rowsError, setRowsError] = useState("");
	const [loading, setLoading] = useState(true);
	const [revision, setRevision] = useState(0);
	const [inserting, setInserting] = useState(false);
	const [pending, setPending] = useState(false);
	const [finishing, setFinishing] = useState(false);
	const [editingCell, setEditingCell] = useState(false);
	const busy = loading || finishing || editingCell;
	const currentPage = loaded?.page ?? 1;
	const confirmedPages = loaded?.confirmedPages ?? 1;
	const result = loaded?.result;
	const readOnly = Boolean(profile.settings?.readOnly || result?.readOnly);
	const updateDeniedColumns = result?.updateDeniedColumns ?? schema?.updateDeniedColumns;
	const deniedIndexes = schema?.columns.flatMap(({name}, index) => updateDeniedColumns?.includes(name) ? [index] : []);
	const canUpdate = Boolean(schema?.columns.some(({name, writable}) => writable && !updateDeniedColumns?.includes(name)));
	const rows = useMemo(() => result?.rows.map((row, index) => ({...row, index})), [result]);
	const canFetchNext = Boolean(result?.hasNext) && currentPage === confirmedPages && currentPage < 10_000;
	const refresh = () => setRevision((current) => current + 1);

	useEffect(() => {
		let valid = true;
		void manager.schema(target).then((response) => {
			if (!valid) return;
			setSchema(response.success ? response.result : undefined);
			setSchemaError(response.success ? "" : response.message);
		});
		return () => {valid = false;};
	}, [target, revision, revisionKey, profile]);

	useEffect(() => {
		let valid = true;
		setLoading(true);
		setRowsError("");
		void manager.rows(target, query, scopedSession, session).then((response) => {
			if (!valid) return;
			if (!response.success) {
				setRowsError(response.message);
			} else if (query.page > 1 && !response.result.rows.length) {
				// Rows may have been deleted since this page was discovered.
				setQuery((current) => ({...current, page: current.fallbackPage ?? 1, fallbackPage: 1}));
				return;
			} else {
				const result = response.result;
				setLoaded((previous) => ({
					page: query.page, result,
					filter: query.filterColumn && query.filter ? {filterColumn: query.filterColumn, filter: query.filter} : {},
					confirmedPages: result.hasNext ? Math.max(previous?.confirmedPages ?? 1, query.page) : query.page,
				}));
			}
			setLoading(false);
		});
		return () => {valid = false;};
	}, [target, query, revision, revisionKey, scopedSession, session, profile]);

	const markPending = () => {
		if (!manual) return;
		setPending(true);
		onPending(true);
	};

	const finish = async (action: "commit" | "rollback") => {
		setFinishing(true);
		try {
			const response = await manager.session(connectionId, session, action);
			if (!response.success) void message.error(response.message);
			else {
				setPending(false);
				onPending(false);
				refresh();
			}
		} finally {
			setFinishing(false);
		}
	};

	const remove = async (row: DatabaseRow & {key: string[]}) => {
		const response = await manager.delete(target, row.key, session, row.editId);
		if (!response.success) {
			void message.error(response.message);
			throw new Error(response.message);
		}
		markPending();
		void message.success(manual ? "删除已加入事务" : "已删除记录");
		if (result?.rows.length === 1 && currentPage > 1) {
			setQuery((current) => ({...current, page: currentPage - 1, fallbackPage: 1}));
		} else refresh();
	};

	const save = async (row: DatabaseRow | null, fields: DatabaseFieldValue[]) => {
		if (row && !row.key) return "缺少主键，请刷新记录";
		const response = row?.key ? await manager.edit(target, row.key, fields, session, row.editId) : await manager.insert(target, fields, scopedSession);
		if (!response.success) return response.message;
		setInserting(false);
		markPending();
		void message.success(manual ? "修改已加入事务" : row ? "已保存记录" : "已新增记录");
		refresh();
	};

	const applyFilter = () => {
		setLoading(true);
		setLoaded(undefined);
		setQuery((current) => ({...current, page: 1, fallbackPage: undefined, filter: filter.trim(),
			filterColumn: column ?? schema?.columns.find(({writable}) => writable)?.name ?? schema?.columns[0]?.name}));
	};
	const goToPage = (page: number, fetchNext = false) => {
		if (busy || page < 1 || page === currentPage) return;
		if (page > confirmedPages && !(fetchNext && canFetchNext && page === confirmedPages + 1)) return;
		setLoading(true);
		setQuery((current) => ({...current, page, fallbackPage: Math.min(currentPage, page - 1)}));
	};
	const tableColumns = schema?.columns.map(({name}, index) => ({
		filterName: name,
		title: <DatabaseFieldDdl name={name} connectionId={connectionId} connectionName={profile.name}
			source={{database, table, column: name}} />,
		key: name,
		render: (_: unknown, row: DatabaseRow) => display(row.cells[index] ?? null)
	})) ?? [];

	return (
		<div className="database-table-workspace">
			<header className="database-table-heading">
				<Typography.Text type="secondary">{profile.name} / {target.database}</Typography.Text>
				<div><strong>{target.table}</strong> {schema && <>
					<Tag>{schema.type === "view" ? "视图" : "表"}</Tag>
					<Button className="database-table-ddl" size="small" onClick={() => onDdl(target)}>DDL</Button>
				</>}</div>
			</header>
			{schemaError ? <Alert type="error" showIcon title={schemaError} action={<Button onClick={refresh}>重试</Button>} /> : !schema ? <Spin /> : <>
					<Flex className="database-table-toolbar" wrap gap={8} align="center">
						{!readOnly && schema.type === "table" && <Button icon={<PlusOutlined />} type="primary" disabled={busy} onClick={() => setInserting(true)}>新增记录</Button>}
						{manual && !profile.settings?.readOnly && <>
							<Button disabled={!pending || busy} onClick={() => void finish("commit")}>提交</Button>
							<Button disabled={!pending || busy} onClick={() => void finish("rollback")}>回滚</Button>
						</>}
						<Space.Compact className="database-filter">
							<Select aria-label="筛选字段" value={column ?? schema.columns.find(({writable}) => writable)?.name ?? schema.columns[0]?.name}
								options={schema.columns.map(({name}) => ({value: name, label: name}))} onChange={setColumn} />
							<Input aria-label="筛选值" disabled={busy} placeholder="包含…" allowClear value={filter} maxLength={1000}
								onChange={(event) => setFilter(event.target.value)} onPressEnter={applyFilter} />
							<Button icon={<SearchOutlined />} disabled={busy} onClick={applyFilter} aria-label="筛选" />
						</Space.Compact>
						{!readOnly && canUpdate && schema.type === "table" && !schema.primaryKey.length && <Typography.Text type="secondary">此表没有主键，双击单元格可修改能唯一定位的记录</Typography.Text>}
					</Flex>
					{rowsError && <Alert type="error" showIcon title={rowsError} />}
					<DatabaseGrid<DatabaseRow & {index: number}> rowSource={{database, table, schema}}
						rowActions={readOnly ? undefined : {
							onSave: save, onDelete: remove, onBusyChange: setEditingCell
						}}
						page={currentPage} loadCellText={loadCellText}
						refresh={{enabled: true, loading, onRefresh: refresh}}
						rowKey={(row) => row.key ? JSON.stringify(row.key) : `page-${currentPage}-${row.index}`}
						columns={tableColumns} loading={busy} dataSource={rows} updateDeniedColumns={deniedIndexes}
						exportTarget={loaded && {connectionId, name: table,
							input: {source: "table", session, database, table, ...loaded.filter}}}
						editing={readOnly || !canUpdate || schema.type !== "table" ? undefined : {
							connectionId, session, column: (index) => schema.columns[index]?.writable ? schema.columns[index] : undefined,
							onBusyChange: setEditingCell,
							onApplied: () => {markPending(); refresh();},
						}} />
					<Flex className="database-table-footer" align="center" justify="space-between" gap={8} wrap>
						<Typography.Text type="secondary">本页 {result?.rows.length.toLocaleString() ?? 0} 行</Typography.Text>
						<DatabasePagination page={currentPage} confirmedPages={confirmedPages} canFetchNext={canFetchNext}
							busy={busy} onPage={goToPage} />
					</Flex>
			</>}
			{schema && inserting && !readOnly && <DatabaseRowEditor schema={schema} row={null} updateDeniedColumns={updateDeniedColumns}
				onClose={() => setInserting(false)} onSave={(fields) => save(null, fields)} />}
		</div>
	);
}
