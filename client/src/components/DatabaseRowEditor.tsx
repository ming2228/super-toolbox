import {useState} from "react";
import {Alert, Empty, Input, Modal, Select, Typography} from "antd";
import type {DatabaseFieldValue, DatabaseRow, DatabaseTableSchema} from "../../../shared/databaseManager.ts";

type EditorMode = "omit" | "value" | "null";
type EditorValue = {mode: EditorMode; value: string};

export default function DatabaseRowEditor({schema, row, updateDeniedColumns, onClose, onSave}: {
	schema: DatabaseTableSchema; row: DatabaseRow | null; onClose: () => void;
	updateDeniedColumns?: readonly string[];
	onSave: (fields: DatabaseFieldValue[]) => Promise<string | undefined>;
}) {
	const [values, setValues] = useState(() => new Map<string, EditorValue>());
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const inputs = schema.columns.flatMap((column, index) => {
		const cell = row?.cells[index];
		if (!column.writable || (row && (schema.primaryKey.includes(column.name) || updateDeniedColumns?.includes(column.name))) ||
			typeof cell === "object" && cell !== null) return [];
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
						<div className="database-field-name">
							<strong>{column.name}</strong> <Typography.Text type="secondary">{column.type}</Typography.Text>
							{column.comment && <Typography.Text type="secondary" className="database-field-comment"
								copyable={{text: column.comment}}>{column.comment}</Typography.Text>}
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
