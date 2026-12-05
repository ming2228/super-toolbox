import {useEffect, useMemo, useState} from "react";
import {DeleteOutlined, EditOutlined, LeftOutlined, PlusOutlined, ReloadOutlined, RightOutlined, SearchOutlined} from "@ant-design/icons";
import {Alert, App, Button, Empty, Flex, Input, Modal, Popconfirm, Select, Space, Spin, Tag, Typography} from "antd";
import type {TableColumnsType} from "antd";
import type {DatabaseCell, DatabaseFieldValue, DatabasePage, DatabaseQuery, DatabaseRow,
	DatabaseTableSchema, DatabaseTarget, MysqlProfile} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import DatabaseGrid from "./DatabaseGrid.tsx";
import type {DatabaseDdlTarget} from "./DatabaseDdlModal.tsx";

type EditorMode = "omit" | "value" | "null";
type EditorValue = {mode: EditorMode; value: string};

function display(value: DatabaseCell) {
	if (value === null) return <Typography.Text type="secondary">NULL</Typography.Text>;
	if (typeof value === "object" && value.kind === "binary") return <Typography.Text type="secondary">{value.bytes} B · 二进制</Typography.Text>;
	const text = typeof value === "string" ? value : value.text + "…";
	return <span className="database-cell" title={text}>{text}</span>;
}

function RowEditor({schema, row, onClose, onSave}: {
	schema: DatabaseTableSchema; row: DatabaseRow | null; onClose: () => void;
	onSave: (fields: DatabaseFieldValue[]) => Promise<string | undefined>;
}) {
	const [values, setValues] = useState(() => new Map<string, EditorValue>());
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const inputs = schema.columns.flatMap((column, index) => {
		const cell = row?.cells[index];
		if (!column.writable || (row && schema.primaryKey.includes(column.name)) || typeof cell === "object" && cell !== null) return [];
		const requiresValue = !column.nullable && column.defaultValue === null && !column.extra.includes("auto_increment");
		const initial: EditorValue = row ? {mode: cell === null ? "null" : "value", value: cell ?? ""}
			: {mode: requiresValue ? "value" : "omit", value: ""};
		return [{column, initial}];
	});
	const change = (column: string, value: EditorValue) => setValues((current) => new Map(current).set(column, value));
	const fields = inputs.flatMap(({column, initial}) => {
		const current = values.get(column.name) ?? initial;
		if (current.mode === "omit" || (row && initial.mode === current.mode &&
			(current.mode === "null" || initial.value === current.value))) return [];
		return [{column: column.name, value: current.mode === "null" ? null : current.value}];
	});
	const submit = async () => {
		setPending(true);
		setError("");
		try {
			setError(await onSave(fields) ?? "");
		} finally {
			setPending(false);
		}
	};
	return (
		<Modal open width={660} title={row ? "编辑记录" : "新增记录"} onCancel={onClose} maskClosable={!pending}
			keyboard={!pending} closable={!pending} onOk={() => void submit()} confirmLoading={pending}
			okText="保存" cancelText="取消" cancelButtonProps={{disabled: pending}}
			okButtonProps={{disabled: Boolean(row && !fields.length)}}>
			<div className="database-row-fields">
				{inputs.map(({column, initial}) => {
					const current = values.get(column.name) ?? initial;
					const modes = [
						...(!row ? [{label: "默认", value: "omit"}] : []),
						{label: "值", value: "value"},
						...(column.nullable ? [{label: "NULL", value: "null"}] : [])
					];
					return <div className="database-row-field" key={column.name}>
						<div className="database-field-name" title={column.comment}>
							<strong>{column.name}</strong> <Typography.Text type="secondary">{column.type}</Typography.Text>
						</div>
						<Select<EditorMode> className="database-field-mode" aria-label={`${column.name} 输入方式`} value={current.mode}
							options={modes} disabled={pending} onChange={(mode) => change(column.name, {...current, mode})} />
						<Input.TextArea aria-label={column.name} value={current.value} disabled={pending || current.mode !== "value"}
							placeholder={current.mode === "omit" ? column.defaultValue ?? "使用数据库默认值" : undefined}
							autoSize={{minRows: 1, maxRows: 5}} maxLength={262_144}
							onChange={(event) => change(column.name, {...current, value: event.target.value})} />
					</div>;
				})}
				{!inputs.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有可编辑字段" />}
			</div>
			{error && <Alert type="error" showIcon title={error} />}
		</Modal>
	);
}

export default function DatabaseTableWorkspace({target: input, profile, session, revisionKey, onPending, onDdl}: {
	target: DatabaseTarget; profile: MysqlProfile; session: string; revisionKey: number;
	onPending: (pending: boolean) => void; onDdl: (target: DatabaseDdlTarget) => void;
}) {
	const {message} = App.useApp();
	const {connectionId, database, table} = input;
	const target = useMemo(() => ({connectionId, database, table}), [connectionId, database, table]);
	const manual = profile.settings?.transaction === "manual";
	const readOnly = Boolean(profile.settings?.readOnly);
	const scopedSession = manual ? session : undefined;
	const [schema, setSchema] = useState<DatabaseTableSchema>();
	const [schemaError, setSchemaError] = useState("");
	const [query, setQuery] = useState<DatabaseQuery>({page: 1, size: 25});
	const [filter, setFilter] = useState("");
	const [column, setColumn] = useState<string>();
	const [result, setResult] = useState<DatabasePage>();
	const [rowsError, setRowsError] = useState("");
	const [loading, setLoading] = useState(true);
	const [revision, setRevision] = useState(0);
	const [editor, setEditor] = useState<{row: DatabaseRow | null}>();
	const [pending, setPending] = useState(false);
	const [finishing, setFinishing] = useState(false);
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
		void manager.rows(target, query, scopedSession).then((response) => {
			if (!valid) return;
			setResult(response.success ? response.result : undefined);
			setRowsError(response.success ? "" : response.message);
			setLoading(false);
		});
		return () => {valid = false;};
	}, [target, query, revision, revisionKey, scopedSession, profile]);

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

	const remove = async (key: string[]) => {
		const response = await manager.delete(target, key, scopedSession);
		if (!response.success) {
			void message.error(response.message);
			throw new Error(response.message);
		}
		markPending();
		void message.success(manual ? "删除已加入事务" : "已删除记录");
		if (result?.rows.length === 1 && query.page > 1) setQuery((current) => ({...current, page: current.page - 1}));
		else refresh();
	};

	const save = async (fields: DatabaseFieldValue[]) => {
		const row = editor?.row;
		const response = row?.key ? await manager.edit(target, row.key, fields, scopedSession) : await manager.insert(target, fields, scopedSession);
		if (!response.success) return response.message;
		setEditor(undefined);
		markPending();
		void message.success(manual ? "修改已加入事务" : row ? "已保存记录" : "已新增记录");
		refresh();
	};

	const applyFilter = () => setQuery((current) => ({...current, page: 1,
		filter: filter.trim(), filterColumn: column ?? schema?.columns.find(({writable}) => writable)?.name ?? schema?.columns[0]?.name}));
	const fields = schema?.columns.map(({name, type}, index) => ({
		title: <span title={type}>{name}{schema.primaryKey.includes(name) && <small className="database-pk">PK</small>}</span>,
		key: name,
		render: (_: unknown, row: DatabaseRow) => display(row.cells[index] ?? null)
	})) ?? [];
	const tableColumns: TableColumnsType<DatabaseRow & {index: number}> = [...fields];
	if (!readOnly && schema?.type === "table" && schema.primaryKey.length) tableColumns.push({
		title: "操作", key: "actions", fixed: "right", width: 126,
		render: (_, row) => <Space size={3}>
			<Button size="small" type="text" icon={<EditOutlined />} disabled={!row.key || loading}
				onClick={() => setEditor({row})}>编辑</Button>
			<Popconfirm title="删除这条记录？" placement="bottomRight" okText="删除" cancelText="取消"
				description={<span className="database-delete-description">{target.database}.{target.table} · {row.key?.join(" / ")}</span>}
				disabled={!row.key || loading} okButtonProps={{danger: true}}
				onConfirm={() => row.key && remove(row.key)}>
				<Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={!row.key || loading}>删除</Button>
			</Popconfirm>
		</Space>
	});

	return (
		<div className="database-table-workspace">
			<header className="database-table-heading">
				<Typography.Text type="secondary">{profile.name} / {target.database}</Typography.Text>
				<div><strong>{target.table}</strong> {schema && <>
					<Tag>{schema.type === "view" ? "视图" : "表"}</Tag>
					<Button size="small" onClick={() => onDdl({...target, viewOnly: true})}>DDL</Button>
				</>}</div>
			</header>
			{schemaError ? <Alert type="error" showIcon title={schemaError} action={<Button onClick={refresh}>重试</Button>} /> : !schema ? <Spin /> : <>
					<Flex className="database-table-toolbar" wrap gap={8} align="center">
						{!readOnly && schema.type === "table" && <Button icon={<PlusOutlined />} type="primary" onClick={() => setEditor({row: null})}>新增记录</Button>}
						{manual && !readOnly && <>
							<Button disabled={!pending || finishing || loading} onClick={() => void finish("commit")}>提交</Button>
							<Button disabled={!pending || finishing || loading} onClick={() => void finish("rollback")}>回滚</Button>
						</>}
						{readOnly && <Tag>只读</Tag>}
						<Button icon={<ReloadOutlined />} onClick={refresh} aria-label="刷新表数据" />
						<Space.Compact className="database-filter">
							<Select aria-label="筛选字段" value={column ?? schema.columns.find(({writable}) => writable)?.name ?? schema.columns[0]?.name}
								options={schema.columns.map(({name}) => ({value: name, label: name}))} onChange={setColumn} />
							<Input aria-label="筛选值" placeholder="包含…" allowClear value={filter} maxLength={1000}
								onChange={(event) => setFilter(event.target.value)} onPressEnter={applyFilter} />
							<Button icon={<SearchOutlined />} onClick={applyFilter} aria-label="筛选" />
						</Space.Compact>
						{!readOnly && schema.type === "table" && !schema.primaryKey.length && <Typography.Text type="secondary">此表没有主键，可查看和新增记录</Typography.Text>}
					</Flex>
					{rowsError ? <Alert type="error" showIcon title={rowsError} /> : <DatabaseGrid
						rowKey={(row) => row.key ? JSON.stringify(row.key) : `page-${query.page}-${row.index}`}
						columns={tableColumns} loading={loading} dataSource={result?.rows.map((row, index) => ({...row, index}))} />}
					<Flex className="database-table-footer" align="center" justify="end" gap={8}>
						<Select aria-label="每页行数" size="small" value={query.size}
							options={[25, 50, 100].map((value) => ({value, label: `${value} 行/页`}))}
							onChange={(size) => setQuery((current) => ({...current, size, page: 1}))} />
						<Button icon={<LeftOutlined />} aria-label="上一页" size="small" disabled={loading || query.page <= 1}
							onClick={() => setQuery((current) => ({...current, page: current.page - 1}))} />
						<Typography.Text>第 {query.page} 页</Typography.Text>
						<Button icon={<RightOutlined />} aria-label="下一页" size="small" disabled={loading || !result?.hasNext || query.page >= 10_000}
							onClick={() => setQuery((current) => ({...current, page: current.page + 1}))} />
					</Flex>
			</>}
			{schema && editor && <RowEditor schema={schema} row={editor.row} onClose={() => setEditor(undefined)} onSave={save} />}
		</div>
	);
}
