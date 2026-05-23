import {useState} from "react";
import {Button, Input, Modal, Popconfirm, Space, Table, Typography, message} from "antd";
import {redis} from "../../http";
import {canUseJsonPretty, formatStringView} from "../../utils/redisFormat.ts";

interface Props {
	connectionId: string;
	redisKey: string;
	value: Record<string, string>;
	readOnly?: boolean;
	onRefresh: () => void;
}

export default function HashEditor({connectionId, redisKey, value, readOnly, onRefresh}: Props) {
	const [newField, setNewField] = useState("");
	const [newValue, setNewValue] = useState("");
	const [preview, setPreview] = useState<{field: string; text: string} | null>(null);
	const [editing, setEditing] = useState<{field: string; value: string} | null>(null);
	const [editDraft, setEditDraft] = useState("");
	const [saving, setSaving] = useState(false);

	const data = Object.entries(value).map(([field, val]) => ({field, value: val, key: field}));

	const saveField = async (field: string, val: string) => {
		const res = await redis.upsertHashField(connectionId, {key: redisKey, field, value: val});
		if (res.code === 200) {
			message.success("已保存");
			onRefresh();
		} else message.error(res.message);
	};

	const removeField = async (field: string) => {
		const res = await redis.deleteHashField(connectionId, {key: redisKey, field});
		if (res.code === 200) {
			message.success("已删除");
			onRefresh();
		} else message.error(res.message);
	};

	const openEdit = (field: string, val: string) => {
		setEditing({field, value: val});
		setEditDraft(val);
	};

	const closeEdit = () => {
		setEditing(null);
		setEditDraft("");
	};

	const submitEdit = async () => {
		if (!editing) return;
		setSaving(true);
		try {
			await saveField(editing.field, editDraft);
			closeEdit();
		} finally {
			setSaving(false);
		}
	};

	return (
		<Space orientation="vertical" style={{width: "100%"}}>
			<Table
				size="small"
				pagination={false}
				dataSource={data}
				columns={[
					{title: "Field", dataIndex: "field", width: 160},
					{
						title: "Value",
						dataIndex: "value",
						render: (val: string) => <Typography.Text ellipsis>{val}</Typography.Text>
					},
					{
						title: "操作",
						width: 220,
						render: (_, row) => (
							<Space>
								<Button size="small" disabled={readOnly} onClick={() => openEdit(row.field, row.value)}>编辑</Button>
								<Button size="small" onClick={() => setPreview({
									field: row.field,
									text: canUseJsonPretty(row.value) ? formatStringView(row.value, "json-pretty") : row.value
								})}>JSON</Button>
								<Popconfirm title="删除字段?" onConfirm={() => removeField(row.field)} disabled={readOnly}>
									<Button size="small" danger disabled={readOnly}>删除</Button>
								</Popconfirm>
							</Space>
						)
					}
				]}
			/>
			<Space wrap>
				<Input placeholder="field" value={newField} onChange={(e) => setNewField(e.target.value)} style={{width: 120}} disabled={readOnly} />
				<Input placeholder="value" value={newValue} onChange={(e) => setNewValue(e.target.value)} style={{width: 200}} disabled={readOnly} />
				<Button type="primary" disabled={readOnly} onClick={() => {
					if (!newField) return;
					saveField(newField, newValue);
					setNewField("");
					setNewValue("");
				}}>添加字段</Button>
			</Space>
			<Modal
				open={!!editing}
				title={`编辑字段：${editing?.field ?? ""}`}
				okText="保存"
				cancelText="取消"
				confirmLoading={saving}
				onOk={submitEdit}
				onCancel={closeEdit}
				destroyOnHidden
			>
				<Space orientation="vertical" style={{width: "100%"}} size="middle">
					<div>
						<Typography.Text type="secondary">Field</Typography.Text>
						<Input value={editing?.field ?? ""} disabled />
					</div>
					<div>
						<Typography.Text type="secondary">Value</Typography.Text>
						<Input.TextArea
							value={editDraft}
							onChange={(e) => setEditDraft(e.target.value)}
							rows={6}
							autoSize={{minRows: 4, maxRows: 16}}
						/>
					</div>
				</Space>
			</Modal>
			<Modal open={!!preview} title={preview?.field} footer={null} onCancel={() => setPreview(null)}>
				<pre style={{whiteSpace: "pre-wrap"}}>{preview?.text}</pre>
			</Modal>
		</Space>
	);
}
