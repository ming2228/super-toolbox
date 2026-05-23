import {useState} from "react";
import {Button, Input, InputNumber, Popconfirm, Space, Table, message} from "antd";
import {redis} from "../../http";

interface Props {
	connectionId: string;
	redisKey: string;
	value: { member: string; score: number }[];
	readOnly?: boolean;
	onRefresh: () => void;
}

export default function ZSetEditor({connectionId, redisKey, value, readOnly, onRefresh}: Props) {
	const [member, setMember] = useState("");
	const [score, setScore] = useState(0);

	const saveMember = async () => {
		if (!member) return;
		const res = await redis.upsertZSetMember(connectionId, {key: redisKey, member, score});
		if (res.code === 200) {
			message.success("已保存");
			setMember("");
			onRefresh();
		} else message.error(res.message);
	};

	const removeMember = async (m: string) => {
		const res = await redis.deleteZSetMember(connectionId, {key: redisKey, member: m});
		if (res.code === 200) {
			message.success("已删除");
			onRefresh();
		} else message.error(res.message);
	};

	return (
		<Space orientation="vertical" style={{width: "100%"}}>
			<Table
				size="small"
				pagination={false}
				dataSource={value.map((row) => ({...row, key: row.member}))}
				columns={[
					{title: "Score", dataIndex: "score", width: 100},
					{title: "Member", dataIndex: "member"},
					{
						title: "操作",
						width: 80,
						render: (_, row) => (
							<Popconfirm title="删除?" onConfirm={() => removeMember(row.member)} disabled={readOnly}>
								<Button size="small" danger disabled={readOnly}>删除</Button>
							</Popconfirm>
						)
					}
				]}
			/>
			<Space>
				<InputNumber value={score} onChange={(v) => setScore(v ?? 0)} disabled={readOnly} />
				<Input placeholder="member" value={member} onChange={(e) => setMember(e.target.value)} style={{width: 200}} disabled={readOnly} />
				<Button type="primary" onClick={saveMember} disabled={readOnly}>添加/更新</Button>
			</Space>
		</Space>
	);
}
