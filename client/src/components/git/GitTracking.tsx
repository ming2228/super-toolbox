import {useState} from "react";
import {Alert, Button, Flex, Input, Modal, Radio, Select, Tag, Typography} from "antd";
import type {BranchSnapshot} from "./gitBranchPicker.ts";
import type {GitRemoteHandle} from "./GitRemote.tsx";

type Props = {
	snapshot: BranchSnapshot;
	current?: string | null;
	upstream?: string;
	locals: string[];
	busy: boolean;
	initial?: string;
	close: () => void;
	submit: GitRemoteHandle["submit"];
};

export default function GitTracking({snapshot, current, upstream, locals, busy, initial, close, submit}: Props) {
	const [refName, setRefName] = useState(initial ?? upstream);
	const [create, setCreate] = useState(!current);
	const [name, setName] = useState("");
	const {branches, remotes, counts} = snapshot;
	const selected = branches.find(item => item.remote + "/" + item.branch === refName);
	const url = remotes.find(item => item.name === selected?.remote)?.url;
	const local = create ? name.trim() : current;
	const duplicate = create && !!local && locals.includes(local);
	const valid = selected && url && local && !duplicate && (create || refName !== upstream);
	const save = async () => {
		if (!valid || busy) return;
		if (await submit("track", {...selected, url, local, create},
			create ? "已新建跟踪分支，当前分支未切换" : "已更新当前分支的上游")) close();
	};
	return <Modal open title="分支跟踪" onCancel={close} onOk={save} cancelText="取消"
		closable={!busy} keyboard={!busy} mask={{closable: !busy}} cancelButtonProps={{disabled: busy}}
		confirmLoading={busy} okButtonProps={{disabled: !valid}} okText={create ? "新建跟踪分支" : "设置上游"}>
		<Flex vertical gap={14}>
			<Flex gap={8} wrap align="center">
				<Typography.Text strong>{current || "分离 HEAD"}</Typography.Text>
				<Typography.Text type="secondary">上游 {upstream || "未设置"}</Typography.Text>
				{counts && <Tag color="blue">领先 {counts.ahead} · 落后 {counts.behind}</Tag>}
			</Flex>
			{!branches.length && <Alert type="info" showIcon title="暂无远程分支，请先抓取"
				action={remotes.length === 1 && remotes[0].url && <Button size="small" disabled={busy}
					onClick={() => {close(); void submit("fetch", {remote: remotes[0].name, url: remotes[0].url}, "抓取完成");}}>抓取</Button>}/>}
			<Select aria-label="远程分支" placeholder="选择远程分支" showSearch disabled={busy} value={selected && refName}
				options={branches.map(item => ({value: item.remote + "/" + item.branch}))}
				onChange={value => {setRefName(value); setName("");}}/>
			<Radio.Group disabled={busy} value={create} onChange={e => setCreate(e.target.value)}>
				<Radio value={false} disabled={!current}>当前分支跟踪</Radio>
				<Radio value={true}>新建本地跟踪分支</Radio>
			</Radio.Group>
			{create && <Input placeholder="新本地分支名" disabled={busy} value={name}
				status={duplicate ? "error" : undefined} onChange={e => setName(e.target.value)}/>}
			{duplicate && <Typography.Text type="danger">本地分支已存在</Typography.Text>}
			{valid && <Typography.Text type="secondary">将 {local} 的上游设为 {refName}。</Typography.Text>}
		</Flex>
	</Modal>;
}
