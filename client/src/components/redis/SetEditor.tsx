import {useState} from "react";
import {Button, Input, Space, Tag, message} from "antd";
import {redis} from "../../http";

interface Props {
	connectionId: string;
	redisKey: string;
	value: string[];
	readOnly?: boolean;
	onRefresh: () => void;
	withVaultUnlock?: (action: () => void | Promise<void>) => Promise<boolean>;
}

export default function SetEditor({connectionId, redisKey, value, readOnly, onRefresh, withVaultUnlock}: Props) {
	const [member, setMember] = useState("");

	const addMember = async () => {
		if (!member) return;
		const run = async () => {
			const res = await redis.addSetMember(connectionId, {key: redisKey, member});
			if (res.code === 200) {
				message.success("已添加");
				setMember("");
				onRefresh();
			} else message.error(res.message);
		};
		if (withVaultUnlock) await withVaultUnlock(run);
		else await run();
	};

	const removeMember = async (m: string) => {
		const run = async () => {
			const res = await redis.deleteSetMember(connectionId, {key: redisKey, member: m});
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
				{value.map((m) => (
					<Tag key={m} closable={!readOnly} onClose={() => removeMember(m)}>{m}</Tag>
				))}
			</Space>
			<Space>
				<Input placeholder="成员" value={member} onChange={(e) => setMember(e.target.value)} onPressEnter={addMember} disabled={readOnly} />
				<Button type="primary" onClick={addMember} disabled={readOnly}>添加</Button>
			</Space>
		</Space>
	);
}
