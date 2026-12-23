import {useEffect, useState} from "react";
import {ReloadOutlined} from "@ant-design/icons";
import {Alert, App, Button, Checkbox, Flex, Form, Input, Modal, Select, Spin, Tooltip, Typography} from "antd";
import type {DatabaseCollation, DatabaseColumn, DatabaseDdl, DatabaseDdlChange, DatabaseTarget} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import DatabaseDdlCode from "./DatabaseDdlCode.tsx";
import {ddlMessage} from "./databaseSqlHover.ts";

const tableActions = [
	{value: "comment", label: "表注释"}, {value: "addColumn", label: "新增字段"},
	{value: "changeColumn", label: "修改字段"}, {value: "dropColumn", label: "删除字段"},
	{value: "addIndex", label: "新增索引"}, {value: "dropIndex", label: "删除索引"}
] as const;

export type DatabaseDdlTarget = Pick<DatabaseTarget, "connectionId" | "database"> & {table?: string};
type FormValues = {
	kind: DatabaseDdlChange["kind"]; name: string; from: string; dataType: string; nullable: boolean;
	comment: string; defaultMode: "none" | "null" | "value"; defaultValue: string; autoIncrement: boolean;
	columns: string[]; unique: boolean; collation: string;
};

function changeFrom(values: FormValues): DatabaseDdlChange {
	switch (values.kind) {
		case "database": return {kind: values.kind, collation: values.collation};
		case "comment": return {kind: values.kind, comment: values.comment ?? ""};
		case "addColumn":
		case "changeColumn": return {kind: values.kind, name: values.name, from: values.from, dataType: values.dataType,
			nullable: Boolean(values.nullable), comment: values.comment ?? "", autoIncrement: values.autoIncrement,
			defaultValue: values.defaultMode === "null" ? null : values.defaultMode === "value" ? values.defaultValue ?? "" : undefined};
		case "addIndex": return {kind: values.kind, name: values.name, columns: values.columns, unique: Boolean(values.unique)};
		default: return {kind: values.kind, name: values.name};
	}
}

export default function DatabaseDdlModal({target, onClose, onChanged}: {
	target: DatabaseDdlTarget; onClose: () => void; onChanged?: () => void;
}) {
	const {connectionId, database, table} = target;
	const {notification} = App.useApp();
	const [form] = Form.useForm<FormValues>();
	const [definition, setDefinition] = useState<DatabaseDdl>();
	const [collations, setCollations] = useState<DatabaseCollation[]>([]);
	const [columns, setColumns] = useState<DatabaseColumn[]>([]);
	const [loading, setLoading] = useState(true);
	const [revision, setRevision] = useState(0);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [preview, setPreview] = useState<{sql: string; change: DatabaseDdlChange}>();
	const kind = Form.useWatch("kind", form);
	const defaultMode = Form.useWatch("defaultMode", form);
	const fieldChange = kind === "changeColumn" || kind === "addColumn";

	useEffect(() => {
		let valid = true;
		const load = async () => {
			if (table) {
				const id = {connectionId, database, table};
				const ddl = await manager.ddl(id, revision > 0);
				if (!valid) return;
				if (!ddl.success) notification.error({key: `ddl-modal-${connectionId}`, title: ddlMessage(ddl.message)});
				else {
					setDefinition(ddl.result);
					form.setFieldValue("comment", ddl.result.comment);
				}
				const schema = await manager.schema(id);
				if (!valid) return;
				if (schema.success) setColumns(schema.result.columns);
				else setError(schema.message);
			} else {
				const response = await manager.collations(connectionId, database);
				if (!valid) return;
				if (response.success) {
					setCollations(response.result.entries);
					form.setFieldValue("collation", response.result.current);
				} else setError(response.message);
			}
			if (valid) setLoading(false);
		};
		void load();
		return () => {valid = false;};
	}, [connectionId, database, table, form, notification, revision]);

	const submit = async () => {
		const values = preview ? undefined : await form.validateFields().catch(() => undefined);
		const change = preview?.change ?? (values ? changeFrom(values) : undefined);
		if (!change) return;
		setBusy(true);
		setError("");
		try {
			const response = await manager.changeDdl(connectionId, database, table, change, Boolean(preview));
			if (!response.success) setError(response.message);
			else if (preview) {
				onChanged?.();
				onClose();
			} else setPreview({sql: response.result.sql, change});
		} finally {
			setBusy(false);
		}
	};

	const columnsOptions = columns.map(({name}) => ({value: name, label: name}));
	return <Modal open width={740} title={<Flex align="center" gap={8}>
		<span>{table ? `修改表 · ${database}.${table}` : `修改架构 · ${database}`}</span>
		{table && <Tooltip title="刷新 DDL">
			<Button size="small" icon={<ReloadOutlined />} aria-label="刷新 DDL" loading={loading} disabled={busy || Boolean(preview)}
				onClick={() => {setError(""); setLoading(true); setRevision((value) => value + 1);}} />
		</Tooltip>}
	</Flex>}
		onCancel={onClose} cancelText="取消" closable={!busy} maskClosable={!busy} keyboard={!busy}
		okText={preview ? "执行 DDL" : "预览 DDL"} confirmLoading={busy} onOk={() => void submit()}
		okButtonProps={{disabled: loading || (!table ? !collations.length : !definition)}}>
		{loading && <Spin />}
		{error && <Alert showIcon type="error" title={error} />}
		<Form form={form} layout="vertical" disabled={loading || busy}
			initialValues={{kind: table ? "comment" : "database", nullable: true, defaultMode: "none"}}>
			{preview ? <>
				<DatabaseDdlCode className="database-ddl-code" value={preview.sql} />
				<Flex gap={8} align="center">
					<Button disabled={busy} onClick={() => setPreview(undefined)}>返回编辑</Button>
					<Typography.Text type="secondary">执行后将更新数据库结构</Typography.Text>
				</Flex>
			</> : !table ? <>
				<Form.Item name="kind" hidden><Input /></Form.Item>
				<Form.Item label="字符集与排序规则" name="collation" rules={[{required: true}]}>
					<Select showSearch options={collations.map(({charset, collation}) => ({value: collation, label: charset + " / " + collation}))} />
				</Form.Item>
			</> : <>
				<Form.Item label="操作" name="kind"><Select options={[...tableActions]} onChange={() => {
					form.setFieldsValue({name: undefined, from: undefined, dataType: undefined, nullable: true,
						comment: definition?.comment, defaultValue: undefined, defaultMode: "none", autoIncrement: false});
				}} /></Form.Item>
				{kind === "changeColumn" && <Form.Item label="原字段" name="from" rules={[{required: true}]}>
					<Select options={columns.filter(({extra}) => !/generated|on update/i.test(extra)).map(({name}) => ({value: name, label: name}))}
						onChange={(name) => {
							const field = columns.find((item) => item.name === name)!;
							form.setFieldsValue({name, dataType: field.type, nullable: field.nullable, comment: field.comment,
								defaultValue: field.defaultValue ?? undefined, defaultMode: field.defaultValue !== null ? "value" : "none",
								autoIncrement: field.extra.includes("auto_increment")});
						}} />
				</Form.Item>}
				{kind === "dropColumn" && <Form.Item label="字段" name="name" rules={[{required: true}]}><Select options={columnsOptions} /></Form.Item>}
				{kind === "dropIndex" && <Form.Item label="索引" name="name" rules={[{required: true}]}>
					<Select options={(definition?.indexes ?? []).map((value) => ({value}))} />
				</Form.Item>}
				{(fieldChange || kind === "addIndex") && <Form.Item label={fieldChange ? "字段名称" : "索引名称"} name="name" rules={[{required: true}]}>
					<Input maxLength={64} />
				</Form.Item>}
				{fieldChange && <>
					<Form.Item label="字段类型" name="dataType" rules={[{required: true}]}><Input placeholder="例如 VARCHAR(120)、BIGINT UNSIGNED" /></Form.Item>
					<Flex gap={12}>
						<Form.Item name="nullable" valuePropName="checked"><Checkbox>允许 NULL</Checkbox></Form.Item>
						<Form.Item name="autoIncrement" valuePropName="checked"><Checkbox>自增</Checkbox></Form.Item>
					</Flex>
					<Form.Item label="默认值" name="defaultMode"><Select options={[
						{value: "none", label: "未设置"}, {value: "null", label: "NULL"}, {value: "value", label: "指定值"}
					]} /></Form.Item>
					{defaultMode === "value" && <Form.Item name="defaultValue"><Input maxLength={4096} /></Form.Item>}
				</>}
				{(fieldChange || kind === "comment") && <Form.Item label="注释" name="comment"><Input.TextArea rows={2} maxLength={fieldChange ? 1024 : 2048} /></Form.Item>}
				{kind === "addIndex" && <>
					<Form.Item label="索引字段" name="columns" rules={[{required: true}]}><Select mode="multiple" options={columnsOptions} /></Form.Item>
					<Form.Item name="unique" valuePropName="checked"><Checkbox>唯一索引</Checkbox></Form.Item>
				</>}
			</>}
		</Form>
	</Modal>;
}
