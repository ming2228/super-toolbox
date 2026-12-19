import {Input, Modal} from "antd";

export function showImportDraft(name: string, content: string) {
	Modal.info({
		title: `「${name}」已被导入覆盖`,
		width: 640,
		content: <>
			<p>已停止旧内容的自动保存。请在关闭前复制需要保留的草稿。</p>
			<Input.TextArea readOnly rows={8} value={content}/>
		</>,
		okText: "关闭草稿",
		mask: {closable: false},
		keyboard: false
	});
}
