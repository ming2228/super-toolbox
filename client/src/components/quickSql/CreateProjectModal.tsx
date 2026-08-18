import {useEffect} from "react";
import {Form, Input, InputNumber, Modal, Radio, Select} from "antd";
import type {SqlDialect, SqlProjectCreateBody, SqlProjectSource} from "../../http/quickSql.ts";

const dialectOptions: {value: SqlDialect; label: string}[] = [
	{value: "mysql", label: "MySQL"},
	{value: "sqlite", label: "SQLite"},
	{value: "pgsql", label: "PostgreSQL"}
];

const defaultPortByDialect: Record<SqlDialect, number | undefined> = {
	mysql: 3306,
	sqlite: undefined,
	pgsql: 5432
};

type FormValues = {
	name: string;
	dialect: SqlDialect;
	source: SqlProjectSource;
	host?: string;
	port?: number;
	dbName?: string;
	sqlitePath?: string;
	username?: string;
	password?: string;
};

export type CreateProjectModalProps = {
	open: boolean;
	submitting?: boolean;
	onCancel: () => void;
	onSubmit: (body: SqlProjectCreateBody) => Promise<boolean>;
};

export default function CreateProjectModal({open, submitting, onCancel, onSubmit}: CreateProjectModalProps) {
	const [form] = Form.useForm<FormValues>();
	const dialect = Form.useWatch("dialect", form);
	const source = Form.useWatch("source", form);

	useEffect(() => {
		if (!open) return;
		form.resetFields();
	}, [open, form]);

	const handleDialectChange = (value: SqlDialect) => {
		form.setFieldsValue({port: defaultPortByDialect[value]});
	};

	const handleOk = async () => {
		const values = await form.validateFields();
		const body: SqlProjectCreateBody = {
			name: values.name,
			dialect: values.dialect,
			source: values.source
		};
		if (values.source === "connection") {
			if (values.dialect === "sqlite") {
				body.sqlitePath = values.sqlitePath;
			} else {
				body.host = values.host;
				body.port = values.port;
				body.dbName = values.dbName;
				body.username = values.username;
				body.password = values.password;
			}
		}
		const ok = await onSubmit(body);
		if (ok) {
			form.resetFields();
			onCancel();
		}
	};

	const showSqlitePath = source === "connection" && dialect === "sqlite";
	const showConnectionFields = source === "connection" && dialect !== "sqlite";

	return (
		<Modal
			title="新建项目"
			open={open}
			onCancel={onCancel}
			onOk={() => void handleOk()}
			okButtonProps={{loading: submitting}}
			destroyOnHidden
		>
			<Form
				form={form}
				layout="vertical"
				initialValues={{name: "", dialect: "mysql", source: "custom", port: defaultPortByDialect.mysql}}
			>
				<Form.Item name="name" label="项目名称" rules={[{required: true, message: "请输入项目名称"}]}>
					<Input maxLength={255} />
				</Form.Item>
				<Form.Item name="dialect" label="方言" rules={[{required: true, message: "请选择方言"}]}>
					<Select options={dialectOptions} onChange={handleDialectChange} />
				</Form.Item>
				<Form.Item name="source" label="来源" rules={[{required: true, message: "请选择来源"}]}>
					<Radio.Group>
						<Radio value="custom">自定义</Radio>
						<Radio value="connection">连接数据库</Radio>
					</Radio.Group>
				</Form.Item>
				{showSqlitePath && (
					<Form.Item
						name="sqlitePath"
						label="SQLite 文件路径"
						rules={[{required: true, message: "请输入文件路径"}]}
					>
						<Input placeholder="/path/to/database.db" />
					</Form.Item>
				)}
				{showConnectionFields && (
					<>
						<Form.Item name="host" label="Host" rules={[{required: true, message: "请输入 Host"}]}>
							<Input placeholder="127.0.0.1" />
						</Form.Item>
						<Form.Item name="port" label="Port" rules={[{required: true, message: "请输入 Port"}]}>
							<InputNumber min={1} max={65535} style={{width: "100%"}} />
						</Form.Item>
						<Form.Item name="dbName" label="数据库名" rules={[{required: true, message: "请输入数据库名"}]}>
							<Input />
						</Form.Item>
						<Form.Item name="username" label="用户名">
							<Input />
						</Form.Item>
						<Form.Item name="password" label="密码">
							<Input.Password />
						</Form.Item>
					</>
				)}
			</Form>
		</Modal>
	);
}
