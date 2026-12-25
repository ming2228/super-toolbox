import {Button, Flex, Modal, Typography} from "antd";
import {ArrowRightOutlined, CheckCircleOutlined, InboxOutlined} from "@ant-design/icons";
import type {Selection, SwitchTarget} from "../../http/git.ts";

const {Text} = Typography;

type Props = {
	target: SwitchTarget; state: Selection; busy: boolean; disabled: boolean;
	canStash: boolean; canCommit: boolean;
	onSave: (save: "stash" | "temp") => void; onCancel: () => void;
};

export default function SwitchPrompt({target, state, busy, disabled, canStash, canCommit, onSave, onCancel}: Props) {
	const staged = state.files.filter(file => file.staged).length;
	const unstaged = state.files.filter(file => file.unstaged).length - state.untrackedCount;
	const ready = !!state.branch && !!state.head;
	return <Modal open title="当前工作区存在未提交的修改" width={500} closable={!busy} keyboard={!busy}
		mask={{closable:false}} onCancel={() => {if (!busy) onCancel();}}
		footer={<Button disabled={busy} onClick={onCancel}>不切换</Button>}>
		<Flex vertical gap={16} style={{paddingBlock:8, overflowWrap:"anywhere"}}>
			<Flex align="center" gap={8} wrap>
				<Text code>{state.branch || "分离 HEAD"}</Text>
				<ArrowRightOutlined/>
				<Text code>{target.branch}</Text>
				{target.track && <Text type="secondary">新建并跟踪 {target.track.remote}/{target.track.branch}</Text>}
			</Flex>
			<Text>已暂存 {staged} 个 · 未暂存 {unstaged} 个 · 未跟踪 {state.untrackedCount} 个</Text>
			<Flex vertical gap={5}>
				<Button type="primary" icon={<InboxOutlined/>} disabled={disabled || !ready || !canStash}
					onClick={() => onSave("stash")}>保存到 Stash 并切换</Button>
				<Text type="secondary">保存全部修改和未跟踪文件。之后可从 Stash 手动恢复。</Text>
			</Flex>
			<Flex vertical gap={5}>
				<Button icon={<CheckCircleOutlined/>} disabled={disabled || !ready || !canCommit}
					onClick={() => onSave("temp")}>创建临时提交并切换</Button>
				<Text type="secondary">将所有修改和未跟踪文件按工作区最新内容提交到当前分支，标题为 <Text code>temp</Text>。以后推送该分支时会包含这次提交。</Text>
			</Flex>
			{!ready && <Text type="warning">当前没有已提交的本地分支，请先手动保存修改。</Text>}
			{ready && (!canStash || !canCommit) && <Text type="warning">当前 Git 版本不支持部分保存操作，请检查 Git 环境。</Text>}
		</Flex>
	</Modal>;
}
