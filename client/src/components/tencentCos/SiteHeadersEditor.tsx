import {useState} from "react";
import {Button, Checkbox, Input, Modal, Select, Space, Table, Typography, message} from "antd";
import {normalizeSiteHeaders, SITE_HEADER_NAMES, type SiteHeaders} from "../../../../server/src/shared/cosStaticSite.ts";

export default function SiteHeadersEditor({value, onChange, disabled = false, allowOmit = false}: {
	value: SiteHeaders; onChange: (next: SiteHeaders) => void; disabled?: boolean; allowOmit?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [editing, setEditing] = useState<string>();
	const [name, setName] = useState("Cache-Control");
	const [suffix, setSuffix] = useState("");
	const [text, setText] = useState("");
	const [omit, setOmit] = useState(false);
	const [msg, holder] = message.useMessage();
	const begin = (key?: string) => {
		setEditing(key);
		setName(key?.startsWith("x-cos-meta-") ? "x-cos-meta-*" : key || "Cache-Control");
		setSuffix(key?.startsWith("x-cos-meta-") ? key.slice(11) : "");
		setText(key ? value[key] || "" : "");
		setOmit(key ? value[key] === null : false);
		setOpen(true);
	};
	const save = () => {
		try {
			const key = name === "x-cos-meta-*" ? "x-cos-meta-" + suffix.trim() : name;
			const entry = normalizeSiteHeaders({[key]: omit ? null : text});
			const canonical = Object.keys(entry)[0];
			if (canonical !== editing && canonical in value) throw new Error("这个 Header 已存在，请编辑现有项");
			const next = {...value};
			if (editing) delete next[editing];
			onChange({...next, ...entry});
			setOpen(false);
		} catch (error) {void msg.error(error instanceof Error ? error.message : "Header 无效");}
	};
	return <>
		{holder}
		<Table size="small" pagination={false} rowKey="name" dataSource={Object.entries(value).map(([name, value]) => ({name, value}))}
			columns={[
				{title: "参数", dataIndex: "name", width: "32%"},
				{title: "值", dataIndex: "value", render: val => val === null ? <Typography.Text type="secondary">不设置（覆盖统一设置）</Typography.Text> : <span style={{overflowWrap: "anywhere"}}>{val}</span>},
				{title: "操作", width: 110, render: (_, row) => <Space size={4}>
					<Button type="link" size="small" disabled={disabled} onClick={() => begin(row.name)}>编辑</Button>
					<Button type="link" size="small" disabled={disabled} onClick={() => {const next = {...value}; delete next[row.name]; onChange(next);}}>删除</Button>
				</Space>}
			]}
			locale={{emptyText: allowOmit ? "未单独设置，全部继承统一 Headers" : "未设置自定义 Headers"}}
			footer={() => <Button type="link" block disabled={disabled} onClick={() => begin()}>添加 Header</Button>}
		/>
		<Modal title={editing ? "编辑 Header" : "添加 Header"} open={open} onCancel={() => setOpen(false)} onOk={save} destroyOnHidden>
			<Space orientation="vertical" style={{width: "100%"}} size="middle">
				<div><Typography.Text>参数</Typography.Text><Select style={{width: "100%", marginTop: 6}} value={name} onChange={setName} options={SITE_HEADER_NAMES.map(n => ({label: n, value: n}))}/></div>
				{name === "x-cos-meta-*" && <Input addonBefore="x-cos-meta-" placeholder="自定义后缀，如 project" value={suffix} onChange={e => setSuffix(e.target.value)}/>}
				{allowOmit && <Checkbox checked={omit} onChange={e => setOmit(e.target.checked)}>不设置此头（取消统一设置）</Checkbox>}
				<div><Typography.Text>值</Typography.Text><Input style={{marginTop: 6}} disabled={omit} value={text} onChange={e => setText(e.target.value)} placeholder={name === "Expires" ? "Wed, 21 Oct 2026 07:28:00 GMT" : name === "Cache-Control" ? "no-cache 或 max-age=3600" : name === "Content-Disposition" ? "inline" : "请输入 Header 值"}/></div>
			</Space>
		</Modal>
	</>;
}
