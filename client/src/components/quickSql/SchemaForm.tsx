import {useMemo, useState} from "react";
import {Button, Checkbox, Collapse, Empty, Input, Popconfirm, Select, Space, Table, Typography} from "antd";
import {DeleteOutlined, PlusOutlined, ShrinkOutlined} from "@ant-design/icons";
import type {SqlColumn, SqlForeignKey, SqlForeignKeyAction, SqlIndex, SqlSchema, SqlTable} from "../../http/quickSql.ts";

const FK_ACTIONS: SqlForeignKeyAction[] = ["CASCADE", "RESTRICT", "SET NULL", "NO ACTION", "SET DEFAULT"];
const FK_ACTION_OPTIONS = FK_ACTIONS.map((v) => ({value: v, label: v}));

function emptyColumn(): SqlColumn {
	return {name: "", type: "VARCHAR(255)", nullable: true, comment: "", defaultValue: null};
}

function emptyIndex(): SqlIndex {
	return {name: "", columns: [], unique: false};
}

function emptyForeignKey(): SqlForeignKey {
	return {name: "", columns: [], refTable: "", refColumns: [], onDelete: "NO ACTION", onUpdate: "NO ACTION"};
}

function emptyTable(): SqlTable {
	return {name: "", comment: "", columns: [], primaryKey: [], indexes: [], foreignKeys: []};
}

type TableEditorProps = {
	table: SqlTable;
	readOnly: boolean;
	allTables: SqlTable[];
	onChange: (next: SqlTable) => void;
};

function ColumnsEditor({table, readOnly, onChange}: {table: SqlTable; readOnly: boolean; onChange: (next: SqlTable) => void}) {
	const updateColumn = (index: number, patch: Partial<SqlColumn>) => {
		const columns = table.columns.slice();
		columns[index] = {...columns[index], ...patch};
		onChange({...table, columns});
	};
	const removeColumn = (index: number) => {
		const removedName = table.columns[index]?.name;
		const columns = table.columns.filter((_, i) => i !== index);
		onChange({...table, columns, primaryKey: table.primaryKey.filter((c) => c !== removedName)});
	};
	const addColumn = () => {
		onChange({...table, columns: [...table.columns, emptyColumn()]});
	};

	return (
		<div className="quick-sql-schema-section">
			<Table<SqlColumn>
				size="small"
				pagination={false}
				rowKey={(_, index) => String(index)}
				dataSource={table.columns}
				locale={{emptyText: "暂无字段"}}
				columns={[
					{
						title: "字段名",
						dataIndex: "name",
						width: 160,
						render: (value: string, _row, index) => (
							<Input
								value={value}
								disabled={readOnly}
								onChange={(e) => updateColumn(index, {name: e.target.value})}
							/>
						)
					},
					{
						title: "类型",
						dataIndex: "type",
						width: 140,
						render: (value: string, _row, index) => (
							<Input
								value={value}
								disabled={readOnly}
								onChange={(e) => updateColumn(index, {type: e.target.value})}
							/>
						)
					},
					{
						title: "可空",
						dataIndex: "nullable",
						width: 64,
						render: (value: boolean, _row, index) => (
							<Checkbox
								checked={value}
								disabled={readOnly}
								onChange={(e) => updateColumn(index, {nullable: e.target.checked})}
							/>
						)
					},
					{
						title: "默认值",
						dataIndex: "defaultValue",
						width: 140,
						render: (value: string | null, _row, index) => (
							<Input
								value={value ?? ""}
								disabled={readOnly}
								placeholder="NULL"
								onChange={(e) => updateColumn(index, {defaultValue: e.target.value === "" ? null : e.target.value})}
							/>
						)
					},
					{
						title: "备注",
						dataIndex: "comment",
						render: (value: string, _row, index) => (
							<Input
								value={value}
								disabled={readOnly}
								onChange={(e) => updateColumn(index, {comment: e.target.value})}
							/>
						)
					},
					...(readOnly
						? []
						: [
								{
									title: "",
									dataIndex: "op",
									width: 40,
									render: (_: unknown, _row: SqlColumn, index: number) => (
										<Button
											type="text"
											danger
											size="small"
											icon={<DeleteOutlined />}
											onClick={() => removeColumn(index)}
										/>
									)
								}
							])
				]}
			/>
			{!readOnly && (
				<Button type="dashed" size="small" icon={<PlusOutlined />} onClick={addColumn} style={{marginTop: 8}}>
					添加字段
				</Button>
			)}
		</div>
	);
}

function IndexesEditor({table, readOnly, onChange}: {table: SqlTable; readOnly: boolean; onChange: (next: SqlTable) => void}) {
	const columnOptions = table.columns.map((c) => ({value: c.name, label: c.name}));

	const updateIndex = (index: number, patch: Partial<SqlIndex>) => {
		const indexes = table.indexes.slice();
		indexes[index] = {...indexes[index], ...patch};
		onChange({...table, indexes});
	};
	const removeIndex = (index: number) => {
		onChange({...table, indexes: table.indexes.filter((_, i) => i !== index)});
	};
	const addIndex = () => {
		onChange({...table, indexes: [...table.indexes, emptyIndex()]});
	};

	return (
		<div className="quick-sql-schema-section">
			{table.indexes.length === 0 && <Typography.Text type="secondary">暂无索引</Typography.Text>}
			{table.indexes.map((index, i) => (
				<Space key={i} className="quick-sql-schema-row" wrap>
					<Input
						placeholder="索引名"
						value={index.name}
						disabled={readOnly}
						style={{width: 160}}
						onChange={(e) => updateIndex(i, {name: e.target.value})}
					/>
					<Select
						mode="multiple"
						placeholder="列"
						value={index.columns}
						disabled={readOnly}
						options={columnOptions}
						style={{minWidth: 200}}
						onChange={(cols) => updateIndex(i, {columns: cols})}
					/>
					<Checkbox checked={index.unique} disabled={readOnly} onChange={(e) => updateIndex(i, {unique: e.target.checked})}>
						唯一
					</Checkbox>
					{!readOnly && <Button type="text" danger icon={<DeleteOutlined />} onClick={() => removeIndex(i)} />}
				</Space>
			))}
			{!readOnly && (
				<Button type="dashed" size="small" icon={<PlusOutlined />} onClick={addIndex} style={{marginTop: 8}}>
					添加索引
				</Button>
			)}
		</div>
	);
}

function ForeignKeysEditor({
	table,
	readOnly,
	allTables,
	onChange
}: {
	table: SqlTable;
	readOnly: boolean;
	allTables: SqlTable[];
	onChange: (next: SqlTable) => void;
}) {
	const columnOptions = table.columns.map((c) => ({value: c.name, label: c.name}));
	const refTableOptions = allTables.filter((t) => t.name !== table.name).map((t) => ({value: t.name, label: t.name}));

	const refColumnOptions = (refTable: string) => {
		const found = allTables.find((t) => t.name === refTable);
		return (found?.columns ?? []).map((c) => ({value: c.name, label: c.name}));
	};

	const updateFk = (index: number, patch: Partial<SqlForeignKey>) => {
		const foreignKeys = table.foreignKeys.slice();
		foreignKeys[index] = {...foreignKeys[index], ...patch};
		onChange({...table, foreignKeys});
	};
	const removeFk = (index: number) => {
		onChange({...table, foreignKeys: table.foreignKeys.filter((_, i) => i !== index)});
	};
	const addFk = () => {
		onChange({...table, foreignKeys: [...table.foreignKeys, emptyForeignKey()]});
	};

	return (
		<div className="quick-sql-schema-section">
			{table.foreignKeys.length === 0 && <Typography.Text type="secondary">暂无外键</Typography.Text>}
			{table.foreignKeys.map((fk, i) => (
				<Space key={i} className="quick-sql-schema-row" wrap>
					<Input
						placeholder="外键名"
						value={fk.name}
						disabled={readOnly}
						style={{width: 140}}
						onChange={(e) => updateFk(i, {name: e.target.value})}
					/>
					<Select
						mode="multiple"
						placeholder="本表列"
						value={fk.columns}
						disabled={readOnly}
						options={columnOptions}
						style={{minWidth: 160}}
						onChange={(cols) => updateFk(i, {columns: cols})}
					/>
					<Select
						placeholder="引用表"
						value={fk.refTable || undefined}
						disabled={readOnly}
						options={refTableOptions}
						style={{minWidth: 140}}
						onChange={(refTable) => updateFk(i, {refTable, refColumns: []})}
					/>
					<Select
						mode="multiple"
						placeholder="引用列"
						value={fk.refColumns}
						disabled={readOnly}
						options={refColumnOptions(fk.refTable)}
						style={{minWidth: 160}}
						onChange={(cols) => updateFk(i, {refColumns: cols})}
					/>
					<Select
						placeholder="ON DELETE"
						value={fk.onDelete}
						disabled={readOnly}
						options={FK_ACTION_OPTIONS}
						style={{minWidth: 130}}
						onChange={(onDelete) => updateFk(i, {onDelete})}
					/>
					<Select
						placeholder="ON UPDATE"
						value={fk.onUpdate}
						disabled={readOnly}
						options={FK_ACTION_OPTIONS}
						style={{minWidth: 130}}
						onChange={(onUpdate) => updateFk(i, {onUpdate})}
					/>
					{!readOnly && <Button type="text" danger icon={<DeleteOutlined />} onClick={() => removeFk(i)} />}
				</Space>
			))}
			{!readOnly && (
				<Button type="dashed" size="small" icon={<PlusOutlined />} onClick={addFk} style={{marginTop: 8}}>
					添加外键
				</Button>
			)}
		</div>
	);
}

function TableEditor({table, readOnly, allTables, onChange}: TableEditorProps) {
	const columnOptions = table.columns.map((c) => ({value: c.name, label: c.name}));
	return (
		<div className="quick-sql-schema-table-editor">
			<Space className="quick-sql-schema-row" wrap>
				<Input
					addonBefore="表名"
					value={table.name}
					disabled={readOnly}
					style={{width: 240}}
					onChange={(e) => onChange({...table, name: e.target.value})}
				/>
				<Input
					addonBefore="备注"
					value={table.comment}
					disabled={readOnly}
					style={{width: 240}}
					onChange={(e) => onChange({...table, comment: e.target.value})}
				/>
			</Space>

			<Typography.Text strong>字段</Typography.Text>
			<ColumnsEditor table={table} readOnly={readOnly} onChange={onChange} />

			<Typography.Text strong>主键</Typography.Text>
			<Select
				mode="multiple"
				value={table.primaryKey}
				disabled={readOnly}
				options={columnOptions}
				style={{width: "100%"}}
				placeholder="选择主键列"
				onChange={(primaryKey) => onChange({...table, primaryKey})}
			/>

			<Typography.Text strong>索引</Typography.Text>
			<IndexesEditor table={table} readOnly={readOnly} onChange={onChange} />

			<Typography.Text strong>外键</Typography.Text>
			<ForeignKeysEditor table={table} readOnly={readOnly} allTables={allTables} onChange={onChange} />
		</div>
	);
}

export type SchemaFormProps = {
	schema: SqlSchema;
	readOnly: boolean;
	onChange: (schema: SqlSchema) => void;
};

function tableMatchesQuery(table: SqlTable, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	const name = (table.name || "(未命名表)").toLowerCase();
	if (name.includes(q) || table.comment.toLowerCase().includes(q)) return true;
	return table.columns.some((c) => c.name.toLowerCase().includes(q));
}

/** 表单方式编辑 SqlSchema：表列表 Collapse，每张表包含字段表格、主键多选、索引与外键列表。 */
export default function SchemaForm({schema, readOnly, onChange}: SchemaFormProps) {
	const [activeKeys, setActiveKeys] = useState<string[]>([]);
	const [tableQuery, setTableQuery] = useState("");

	const visibleTables = useMemo(
		() =>
			schema.tables
				.map((table, index) => ({table, index}))
				.filter(({table}) => tableMatchesQuery(table, tableQuery)),
		[schema.tables, tableQuery]
	);

	const updateTable = (index: number, next: SqlTable) => {
		const tables = schema.tables.slice();
		tables[index] = next;
		onChange({tables});
	};

	const removeTable = (index: number) => {
		onChange({tables: schema.tables.filter((_, i) => i !== index)});
	};

	const addTable = () => {
		const nextIndex = schema.tables.length;
		setTableQuery("");
		onChange({tables: [...schema.tables, emptyTable()]});
		setActiveKeys((keys) => [...keys, String(nextIndex)]);
	};

	if (schema.tables.length === 0 && readOnly) {
		return <Empty description="暂无表结构" />;
	}

	return (
		<div className="quick-sql-schema-form">
			{schema.tables.length > 0 && (
				<div className="quick-sql-schema-form-toolbar">
					<Input
						allowClear
						size="small"
						className="quick-sql-schema-form-search"
						placeholder="搜索表名、备注或字段"
						value={tableQuery}
						onChange={(e) => setTableQuery(e.target.value)}
					/>
					<Button
						size="small"
						icon={<ShrinkOutlined />}
						disabled={activeKeys.length === 0}
						onClick={() => setActiveKeys([])}
					>
						收起全部
					</Button>
				</div>
			)}
			{visibleTables.length === 0 ? (
				<Empty description={tableQuery.trim() ? "没有匹配的表" : "暂无表结构"} />
			) : (
				<div className="quick-sql-schema-form-list">
					<Collapse
						activeKey={activeKeys}
						destroyOnHidden
						onChange={(keys) => setActiveKeys(Array.isArray(keys) ? keys : [keys])}
						items={visibleTables.map(({table, index}) => ({
							key: String(index),
							label: table.name || "(未命名表)",
							extra: !readOnly && (
								<Popconfirm
									title="删除该表？"
									okText="删除"
									cancelText="取消"
									okButtonProps={{danger: true}}
									onConfirm={() => removeTable(index)}
								>
									<span onClick={(e) => e.stopPropagation()}>
										<Button type="text" danger size="small" icon={<DeleteOutlined />} />
									</span>
								</Popconfirm>
							),
							children: (
								<TableEditor
									table={table}
									readOnly={readOnly}
									allTables={schema.tables}
									onChange={(next) => updateTable(index, next)}
								/>
							)
						}))}
					/>
				</div>
			)}
			{!readOnly && (
				<Button type="dashed" icon={<PlusOutlined />} onClick={addTable} className="quick-sql-schema-form-add" block>
					添加表
				</Button>
			)}
		</div>
	);
}
