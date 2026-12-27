import {checkedScore, scoreText} from "../../utils/redisPrecision.ts";
import {memo, useMemo, useState} from "react";
import {Button, Input, message, Popconfirm, Space, Table, Typography} from "antd";
import {looksLikeJsonStructure} from "../../utils/jsonFormatAsync.ts";
import {previewCellText} from "./redisCellPreview.ts";

export type ZSetRow = {member: string; score: number};

interface TableProps {
	rows: ZSetRow[];
	readOnly?: boolean;
	scrollY?: number;
	onEdit: (member: string) => void;
	onPreviewJson: (member: string) => void;
	onDelete: (member: string) => void;
}

export const ZSetFieldTable = memo(function ZSetFieldTable({
	rows,
	readOnly,
	scrollY,
	onEdit,
	onPreviewJson,
	onDelete
}: TableProps) {
	const data = useMemo(() => rows.map((row) => ({...row, key: row.member})), [rows]);

	return (
		<Table
			size="small"
			pagination={false}
			dataSource={data}
			scroll={scrollY != null ? {y: scrollY} : undefined}
			columns={[
				{title: "Score", dataIndex: "score", width: 100, render: scoreText},
				{
					title: "Member",
					dataIndex: "member",
					render: (member: string) => (
						<Typography.Text ellipsis title={member}>
							{previewCellText(member)}
						</Typography.Text>
					)
				},
				{
					title: "操作",
					width: 220,
					render: (_, row) => {
						const raw = row.member;
						return (
							<Space>
								<Button size="small" disabled={readOnly} onClick={() => onEdit(row.member)}>
									编辑
								</Button>
								<Button
									size="small"
									disabled={!looksLikeJsonStructure(raw)}
									onClick={() => onPreviewJson(row.member)}
								>
									JSON
								</Button>
								<Popconfirm
									title="删除成员?"
									onConfirm={() => onDelete(row.member)}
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
	onAdd: (member: string, score: number) => void;
}

export function ZSetFieldAddRow({readOnly, onAdd}: AddRowProps) {
	const [member, setMember] = useState("");
	const [score, setScore] = useState("0");

	return (
		<Space wrap>
			<Input aria-label="Score" style={{width: 120}} value={score} onChange={e => setScore(e.target.value)} disabled={readOnly} />
			<Input
				placeholder="member"
				value={member}
				onChange={(e) => setMember(e.target.value)}
				style={{width: 200}}
				disabled={readOnly}
			/>
			<Button
				type="primary"
				disabled={readOnly}
				onClick={() => {
					if (!member) return;
					try { onAdd(member, checkedScore(score)); }
					catch (error) { message.error((error as Error).message); return; }
					setMember("");
				}}
			>
				添加/更新
			</Button>
		</Space>
	);
}
