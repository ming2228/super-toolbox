import {useEffect, useRef, useState} from "react";
import {
	Button,
	Descriptions,
	Form,
	Input,
	InputNumber,
	message,
	Modal,
	Popconfirm,
	Space,
	Typography
} from "antd";
import mysqlConn, {type MysqlConnInput, type MysqlConnPublic} from "../../http/mysqlConn.ts";
import {isVaultLockedMessage} from "../../utils/vaultLocked.ts";

const {Text, Paragraph} = Typography;

type Mode = "list" | "create" | "edit";

export type MysqlConnSelectModalProps = {
	open: boolean;
	onCancel: () => void;
	onSelect: (connId: string, connName: string) => void;
	onNeedVaultUnlock: (retry: () => Promise<void>) => void;
};

export default function MysqlConnSelectModal({
	open,
	onCancel,
	onSelect,
	onNeedVaultUnlock
}: MysqlConnSelectModalProps) {
	const [mode, setMode] = useState<Mode>("list");
	const [conns, setConns] = useState<MysqlConnPublic[]>([]);
	const [loading, setLoading] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [editingConn, setEditingConn] = useState<MysqlConnPublic | null>(null);
	const [form] = Form.useForm<MysqlConnInput>();
	const activeFetchRef = useRef(false);

	const requestVaultUnlockFor = (msg: string, retry: () => Promise<void>) => {
		if (!isVaultLockedMessage(msg)) return false;
		onNeedVaultUnlock(retry);
		return true;
	};

	const loadConns = async () => {
		if (activeFetchRef.current) return;
		activeFetchRef.current = true;
		setLoading(true);
		try {
			const res = await mysqlConn.listMysqlConns();
			if (res.code === 200 && res.result) {
				setConns(res.result);
			}
		} catch {
			// ignore
		} finally {
			setLoading(false);
			activeFetchRef.current = false;
		}
	};

	useEffect(() => {
		if (open) {
			setConns([]);
			setMode("list");
			setLoading(false);
			activeFetchRef.current = false;
		}
	}, [open]);

	useEffect(() => {
		if (open && mode === "list") {
			void loadConns();
		}
	}, [open, mode]);

	const handleSelect = async (conn: MysqlConnPublic) => {
		onSelect(conn.id, conn.name);
		onCancel();
	};

	const handleDelete = async (id: string) => {
		try {
			const res = await mysqlConn.deleteMysqlConn(id);
			if (res.code === 200) {
				message.success("已删除");
				setConns((prev) => prev.filter((c) => c.id !== id));
			} else {
				const msg = res.message || "删除失败";
				if (!requestVaultUnlockFor(msg, () => handleDelete(id))) message.error(msg);
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : "删除失败";
			if (!requestVaultUnlockFor(msg, () => handleDelete(id))) message.error(msg);
		}
	};

	const handleCreate = async () => {
		try {
			const values = await form.validateFields();
			setSubmitting(true);
			const res = await mysqlConn.createMysqlConn(values);
			if (res.code === 200 && res.result) {
				message.success("已保存");
				setMode("list");
				void loadConns();
			} else {
				const msg = res.message || "保存失败";
				if (!requestVaultUnlockFor(msg, handleCreate)) message.error(msg);
			}
		} catch (e) {
			if (e instanceof Error) {
				if (!requestVaultUnlockFor(e.message, handleCreate)) message.error(e.message || "保存失败");
			} else {
				message.error("保存失败");
			}
		} finally {
			setSubmitting(false);
		}
	};

	const handleUpdate = async () => {
		if (!editingConn) return;
		try {
			const values = await form.validateFields();
			setSubmitting(true);
			const res = await mysqlConn.updateMysqlConn(editingConn.id, values);
			if (res.code === 200 && res.result) {
				message.success("已更新");
				setMode("list");
				void loadConns();
			} else {
				const msg = res.message || "更新失败";
				if (!requestVaultUnlockFor(msg, handleUpdate)) message.error(msg);
			}
		} catch (e) {
			if (e instanceof Error) {
				if (!requestVaultUnlockFor(e.message, handleUpdate)) message.error(e.message || "更新失败");
			} else {
				message.error("更新失败");
			}
		} finally {
			setSubmitting(false);
		}
	};

	const openCreate = () => {
		form.resetFields();
		form.setFieldsValue({port: 3306});
		setMode("create");
	};

	const openEdit = (conn: MysqlConnPublic) => {
		setEditingConn(conn);
		form.resetFields();
		form.setFieldsValue({
			name: conn.name,
			host: conn.host,
			port: conn.port,
			user: conn.user,
			password: ""
		});
		setMode("edit");
	};

	const handleBack = () => {
		setEditingConn(null);
		setMode("list");
		void loadConns();
	};

	const handleModalCancel = () => {
		if (mode === "list") {
			onCancel();
		} else {
			handleBack();
		}
	};

	const renderList = () => (
		<>
			<div style={{marginBottom: 12, display: "flex", justifyContent: "space-between", alignItems: "center"}}>
				<Text type="secondary">已保存的 MySQL 连接（密码加密存储）</Text>
				<Button type="primary" onClick={openCreate}>
					新增连接
				</Button>
			</div>
			{conns.length === 0 && !loading ? (
				<div style={{textAlign: "center", padding: "32px 0"}}>
					<Text type="secondary">暂无保存的连接，点击右上角「新增连接」添加</Text>
				</div>
			) : (
				<div style={{display: "flex", flexDirection: "column", gap: 8}}>
					{(Array.isArray(conns) ? conns : []).map((conn) => (
						<div
							key={conn.id}
							style={{
								border: "1px solid #d9d9d9",
								borderRadius: 6,
								padding: "10px 14px",
								display: "flex",
								justifyContent: "space-between",
								alignItems: "center"
							}}
						>
							<div>
								<Text strong>{conn.name}</Text>
								<Paragraph type="secondary" style={{marginBottom: 0, fontSize: 12}}>
									{conn.host}:{conn.port} · {conn.user}
								</Paragraph>
							</div>
							<Space>
								<Button size="small" type="primary" onClick={() => void handleSelect(conn)}>
									选择
								</Button>
								<Button size="small" onClick={() => openEdit(conn)}>
									编辑
								</Button>
								<Popconfirm
									title="确定删除该连接？"
									onConfirm={() => void handleDelete(conn.id)}
									okText="删除"
									cancelText="取消"
								>
									<Button size="small" danger>
										删除
									</Button>
								</Popconfirm>
							</Space>
						</div>
					))}
				</div>
			)}
		</>
	);

	const renderForm = (isEdit: boolean) => (
		<Form form={form} layout="vertical">
			<Descriptions column={1} size="small" style={{marginBottom: 12}}>
				{isEdit && editingConn && (
					<Descriptions.Item label="ID">
						<Text type="secondary" style={{fontFamily: "monospace"}}>
							{editingConn.id}
						</Text>
					</Descriptions.Item>
				)}
			</Descriptions>
			<Form.Item
				name="name"
				label="名称"
				rules={[{required: true, message: "请输入连接名称"}, {max: 255, message: "名称过长"}]}
				extra={isEdit ? undefined : "自动从 host:port 生成，可手动修改"}
			>
				<Input placeholder="如：生产库 127.0.0.1:3306" />
			</Form.Item>
			<Form.Item name="host" label="Host" rules={[{required: true, message: "请输入 Host"}]}>
				<Input placeholder="127.0.0.1" />
			</Form.Item>
			<Form.Item name="port" label="Port" rules={[{required: true, message: "请输入 Port"}]}>
				<InputNumber min={1} max={65535} style={{width: "100%"}} />
			</Form.Item>
			<Form.Item name="user" label="用户名" rules={[{required: true, message: "请输入用户名"}]}>
				<Input placeholder="root" />
			</Form.Item>
			<Form.Item
				name="password"
				label="密码"
				rules={[{required: !isEdit, message: "请输入密码"}]}
				extra={isEdit ? "留空则保留原密码" : undefined}
			>
				<Input.Password placeholder={isEdit ? "留空则保留原密码" : "密码"} />
			</Form.Item>
			<Space>
				<Button
					type="primary"
					loading={submitting}
					onClick={isEdit ? () => void handleUpdate() : () => void handleCreate()}
				>
					{isEdit ? "更新" : "保存"}
				</Button>
				<Button onClick={handleBack}>返回列表</Button>
			</Space>
		</Form>
	);

	return (
		<Modal
			title={mode === "list" ? "选择 MySQL 连接" : mode === "create" ? "新增连接" : "编辑连接"}
			open={open}
			onCancel={handleModalCancel}
			footer={null}
			width={mode === "list" ? 700 : 500}
			destroyOnHidden
		>
			{mode === "list" && renderList()}
			{(mode === "create" || mode === "edit") && renderForm(mode === "edit")}
		</Modal>
	);
}
