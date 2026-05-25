import {memo, useMemo, useState} from "react";
import {Button, Input, Popconfirm, Space, Table, Typography} from "antd";
import {looksLikeJsonStructure} from "../../utils/jsonFormatAsync.ts";
import {previewCellText} from "./redisCellPreview.ts";

interface TableProps {
	value: Record<string, string>;
	readOnly?: boolean;
	scrollY?: number;
	onEdit: (field: string) => void;
	onPreviewJson: (field: string) => void;
	onDelete: (field: string) => void;
}

/** 与弹窗状态隔离，避免打开编辑/JSON 时重绘整表（含超大 field 文本） */
export const HashFieldTable = memo(function HashFieldTable({
	value,
	readOnly,
	scrollY,
	onEdit,
	onPreviewJson,
	onDelete
}: TableProps) {
	const data = useMemo(
		() => Object.keys(value).map((field) => ({field, key: field})),
		[value]
	);

	return (
		<Table
			size="small"
			pagination={false}
			dataSource={data}
			scroll={scrollY != null ? {y: scrollY} : undefined}
			columns={[
				{title: "Field", dataIndex: "field", width: 160},
				{
					title: "Value",
					dataIndex: "field",
					render: (field: string) => (
						<Typography.Text ellipsis title={field}>
							{previewCellText(value[field] ?? "")}
						</Typography.Text>
					)
				},
				{
					title: "操作",
					width: 220,
					render: (_, row) => {
						const raw = value[row.field] ?? "";
						return (
							<Space>
								<Button size="small" disabled={readOnly} onClick={() => onEdit(row.field)}>
									编辑
								</Button>
								<Button
									size="small"
									disabled={!looksLikeJsonStructure(raw)}
									onClick={() => onPreviewJson(row.field)}
								>
									JSON
								</Button>
								<Popconfirm
									title="删除字段?"
									onConfirm={() => onDelete(row.field)}
									disabled={readOnly}
								>
									<Button size="small" danger disabled={readOnly}>
										删除
									</Button>
								</Popconfirm>
							</Space>
						);
					}
				}
			]}
		/>
	);
});

interface AddRowProps {
	readOnly?: boolean;
	onAdd: (field: string, val: string) => void;
}

export function HashFieldAddRow({readOnly, onAdd}: AddRowProps) {
	const [newField, setNewField] = useState("");
	const [newValue, setNewValue] = useState("");
	return (
		<Space wrap>
			<Input
				placeholder="field"
				value={newField}
				onChange={(e) => setNewField(e.target.value)}
				style={{width: 120}}
				disabled={readOnly}
			/>
			<Input
				placeholder="value"
				value={newValue}
				onChange={(e) => setNewValue(e.target.value)}
				style={{width: 200}}
				disabled={readOnly}
			/>
			<Button
				type="primary"
				disabled={readOnly}
				onClick={() => {
					if (!newField) return;
					onAdd(newField, newValue);
					setNewField("");
					setNewValue("");
				}}
			>
				添加字段
			</Button>
		</Space>
	);
}
