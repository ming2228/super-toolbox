import {useState} from "react";
import {DeleteOutlined, EditOutlined} from "@ant-design/icons";
import {Button, Popconfirm, Space} from "antd";
import type {DatabaseFieldValue, DatabaseRow, DatabaseRowSource} from "../../../shared/databaseManager.ts";
import DatabaseRowEditor from "./DatabaseRowEditor.tsx";
import type {DatabaseGridColumn} from "./DatabaseGrid.tsx";

type KeyedRow = DatabaseRow & {key: string[]};
export type DatabaseRowActions = {
	onSave: (row: KeyedRow, fields: DatabaseFieldValue[]) => Promise<string | undefined>;
	onDelete: (row: KeyedRow) => Promise<void>;
	onBusyChange: (busy: boolean) => void;
};

export function useDatabaseRowActions<Row extends DatabaseRow>(source: DatabaseRowSource | undefined,
	actions: DatabaseRowActions | undefined, busy: boolean, denied?: readonly number[]) {
	const [selected, setSelected] = useState<KeyedRow>();
	const schema = source?.schema;
	if (!source || !actions || schema?.type !== "table" || !schema.primaryKey.length ||
		!schema.primaryKey.every(key => schema.columns.some(c => c.name === key))) return {};
	const excluded = schema.columns.filter((c, i) => denied?.includes(i) || schema.updateDeniedColumns?.includes(c.name))
		.map(c => c.name);
	const run = async <T,>(operation: () => Promise<T>) => {
		actions.onBusyChange(true);
		try {
			return await operation();
		} finally {
			actions.onBusyChange(false);
		}
	};
	const column: DatabaseGridColumn<Row> = {
		title: "操作", key: "actions", fixed: "right", width: 160, align: "center",
		render: (_, row) => {
			const record = row.key?.length === schema.primaryKey.length ? {...row, key: row.key} : undefined;
			const editable = schema.columns.some((c, i) => c.writable && !schema.primaryKey.includes(c.name) &&
				!excluded.includes(c.name) && (row.cells[i] === null || typeof row.cells[i] === "string"));
			return <Space size={3}>
				<Button size="small" type="text" icon={<EditOutlined />} disabled={!record || busy || !editable}
					onClick={() => setSelected(record)}>编辑</Button>
				<Popconfirm title="删除这条记录？" placement="bottomRight" okText="删除" cancelText="取消"
					description={<span className="database-delete-description">{source.database}.{source.table} · {record?.key.join(" / ")}</span>}
					disabled={!record || busy} okButtonProps={{danger: true}}
					onConfirm={() => record && !busy && run(() => actions.onDelete(record))}>
					<Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={!record || busy}>删除</Button>
				</Popconfirm>
			</Space>;
		}
	};
	const editor = selected && <DatabaseRowEditor schema={schema} row={selected} updateDeniedColumns={excluded}
		onClose={() => setSelected(undefined)} onSave={fields => run(async () => {
			const error = await actions.onSave(selected, fields);
			if (!error) setSelected(undefined);
			return error;
		})} />;
	return {column, editor};
}
