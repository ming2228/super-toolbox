import {useEffect, useState} from "react";
import {Button, Flex, Modal, Select, Typography} from "antd";
import gitApi, {type GitFileChange} from "../../http/git.ts";

export default function BranchComparison({repoId, worktree, from, to}: {
	repoId: string; worktree?: string; from: string; to?: string;
}) {
	const [open, setOpen] = useState(false);
	const [files, setFiles] = useState<GitFileChange[]>();
	const [path, setPath] = useState<string>();
	const [text, setText] = useState("");
	useEffect(() => {
		if (!open || !to) return;
		let active = true;
		setText("正在比较…");
		void gitApi.compare(repoId, from, to, worktree, path).then(res => {
			if (!active) return;
			if (!res.success) return setText(res.message);
			if (typeof res.result === "string") return setText(res.result || "没有文本差异");
			setFiles(res.result);
			setText(res.result.length ? "选择文件查看差异" : "文件内容相同");
		});
		return () => {active = false;};
	}, [open, from, to, repoId, worktree, path]);
	return <>
		<Button style={{marginTop:12}} disabled={!to} onClick={() => setOpen(true)}>查看提交差异</Button>
		<Modal open={open} title="查看提交差异" footer={null} width={820} onCancel={() => setOpen(false)}>
			<Flex vertical gap={12}>
				<Typography.Text>本地 {from.slice(0,10)} → 远端 {to?.slice(0,10)}</Typography.Text>
				<Select showSearch placeholder="选择文件" value={path} onChange={setPath}
					options={files?.map(file => ({value:file.path, label:file.status + "  " + file.path}))}/>
				<pre style={{overflow:"auto",maxHeight:"55vh"}}>{text}</pre>
			</Flex>
		</Modal>
	</>;
}
