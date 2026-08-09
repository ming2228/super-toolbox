import {useState} from "react";
import {Button, Input, List, Popconfirm, Space, Typography, message} from "antd";
import {redis} from "../../http";

interface Props {
	connectionId: string;
	redisKey: string;
	value: string[];
	readOnly?: boolean;
	onRefresh: () => void;
	withVaultUnlock?: (action: () => void | Promise<void>) => Promise<boolean>;
}

export default function ListEditor({connectionId, redisKey, value, readOnly, onRefresh, withVaultUnlock}: Props) {
	const [newItem, setNewItem] = useState("");

	const addItem = async (position: "left" | "right") => {
		if (!newItem) return;
		const run = async () => {
			const res = await redis.pushListItem(connectionId, {key: redisKey, value: newItem, position});
			if (res.code === 200) {
				message.success("已添加");
				setNewItem("");
				onRefresh();
			} else message.error(res.message);
		};
		if (withVaultUnlock) await withVaultUnlock(run);
		else await run();
	};

	const removeItem = async (item: string, index: number) => {
		const run = async () => {
			const res = await redis.deleteListItem(connectionId, {key: redisKey, value: item, index});
			if (res.code === 200) {
				message.success("已删除");
				onRefresh();
			} else message.error(res.message);
		};
		if (withVaultUnlock) await withVaultUnlock(run);
		else await run();
	};

	return (
		<Space orientation="vertical" style={{width: "100%"}}>
			<Space wrap>
				<Input placeholder="新元素" value={newItem} onChange={(e) => setNewItem(e.target.value)} style={{width: 240}} disabled={readOnly} />
				<Button disabled={readOnly} onClick={() => addItem("left")}>左侧插入</Button>
				<Button type="primary" disabled={readOnly} onClick={() => addItem("right")}>右侧插入</Button>
			</Space>
			<List
				size="small"
				bordered
				dataSource={value.map((item, index) => ({item, index}))}
				renderItem={({item, index}) => (
					<List.Item
						actions={[
							<Popconfirm key="del" title="删除该项?" onConfirm={() => removeItem(item, index)} disabled={readOnly}>
								<Button size="small" danger disabled={readOnly}>删除</Button>
							</Popconfirm>
						]}
					>
						<Typography.Text code>[{index}]</Typography.Text> {item}
					</List.Item>
				)}
			/>
		</Space>
	);
}
