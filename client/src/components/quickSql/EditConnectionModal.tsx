import {useEffect} from "react";
import {Form, Input, InputNumber, Modal, Typography} from "antd";
import type {SqlDialect, SqlProjectPublic, SqlProjectUpdateBody} from "../../http/quickSql.ts";

const dialectLabels: Record<SqlDialect, string> = {
	mysql: "MySQL",
	sqlite: "SQLite",
	pgsql: "PostgreSQL"
};

type FormValues = {
	name: string;
	host?: string;
	port?: number;
	dbName?: string;
	sqlitePath?: string;
	username?: string;
	password?: string;
};

export type EditConnectionModalProps = {
	open: boolean;
	project: SqlProjectPublic | null;
	submitting?: boolean;
	onCancel: () => void;
	onSubmit: (body: SqlProjectUpdateBody) => Promise<boolean>;
};

/**
 * 编辑连库项目的连接信息。方言不可修改（由后端拒绝），用户名/密码不会从服务端回传，
 * 留空表示保留原值 —— 这正是 Vault 被清空/重置后重新填入密码的入口，无需删库重建。
 */
export default function EditConnectionModal({open, project, submitting, onCancel, onSubmit}: EditConnectionModalProps) {
	const [form] = Form.useForm<FormValues>();

	useEffect(() => {
		if (!open || !project) return;
		form.setFieldsValue({
			name: project.name,
			host: project.host ?? undefined,
			port: project.port ?? undefined,
			dbName: project.dbName ?? undefined,
			sqlitePath: project.sqlitePath ?? undefined,
			username: "",
			password: ""
		});
	}, [open, project, form]);

	if (!project) return null;

	const isSqlite = project.dialect === "sqlite";

	const handleOk = async () => {
		const values = await form.validateFields();
		const body: SqlProjectUpdateBody = {name: values.name};
		if (isSqlite) {
			body.sqlitePath = values.sqlitePath;
		} else {
			body.host = values.host;
			body.port = values.port;
			body.dbName = values.dbName;
			if (values.username) body.username = values.username;
			if (values.password) body.password = values.password;
		}
		const ok = await onSubmit(body);
		if (ok) onCancel();
	};

	return (
		<Modal
			title="编辑连接"
			open={open}
			onCancel={onCancel}
			onOk={() => void handleOk()}
			okButtonProps={{loading: submitting}}
			destroyOnHidden
		>
			<Form form={form} layout="vertical">
				<Form.Item label="方言">
					<Typography.Text type="secondary">{dialectLabels[project.dialect]}（不可修改）</Typography.Text>
				</Form.Item>
				<Form.Item name="name" label="项目名称" rules={[{required: true, message: "请输入项目名称"}]}>
					<Input maxLength={255} />
				</Form.Item>
				{isSqlite ? (
					<Form.Item
						name="sqlitePath"
						label="SQLite 文件路径"
						rules={[{required: true, message: "请输入文件路径"}]}
					>
						<Input placeholder="/path/to/database.db" />
					</Form.Item>
				) : (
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
						<Form.Item name="username" label="用户名" extra="留空则保留原用户名">
							<Input />
						</Form.Item>
						<Form.Item name="password" label="密码" extra="留空则保留原密码；Vault 被清空/重置后需在此重新输入">
							<Input.Password />
						</Form.Item>
					</>
				)}
			</Form>
		</Modal>
	);
}
