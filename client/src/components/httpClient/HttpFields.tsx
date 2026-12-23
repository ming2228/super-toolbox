import {useMemo, useState} from "react";
import {Alert, Button, Checkbox, Flex, Input, Modal, Popconfirm, Select, Table, Tag, Typography, message} from "antd";
import type {HttpField} from "../../http/httpClient.ts";
import {fieldLabel, fieldUsesJson, matchesField, overrideValue} from "./httpChanges.ts";

type Save = (row: HttpField, value?: unknown) => Promise<boolean>;

function display(value: unknown) {
	if (value === undefined) return "（无）";
	if (value === "") return "（空字符串）";
	return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function OverrideEditor({row, save, busy, close}: {row: HttpField; save: Save; busy: boolean; close: () => void}) {
	const json = fieldUsesJson(row.field);
	const current = row.overridden ? row.value : row.hidden ? undefined : row.sharedValue;
	const [text, setText] = useState(current === undefined ? "" : json ? JSON.stringify(current, null, 2) : String(current));
	return <Modal open title={row.path.join(" / ") + " · " + fieldLabel(row)} onCancel={close}
		confirmLoading={busy} okText="保存个人覆盖" onOk={async () => {
			try {
				if (await save(row, overrideValue(row.field, text))) close();
			} catch (error) {
				message.error(error instanceof SyntaxError ? "请输入有效的 JSON" : String(error));
			}
		}}>
		<Typography.Text type="secondary">共享值</Typography.Text>
		<pre style={{maxHeight: 160, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere"}}>
			{row.hidden ? "加密数据" : display(row.sharedValue)}
		</pre>
		<Typography.Paragraph>{json ? "个人值（JSON）" : "个人值（留空会保存为空字符串，恢复共享值请使用重置）"}</Typography.Paragraph>
		<Input.TextArea autoFocus autoSize={{minRows: 3, maxRows: 12}} value={text} onChange={e => setText(e.target.value)} />
	</Modal>;
}

export function HttpFields({rows, initialResource, shared, busy, save}: {
	rows: HttpField[]; initialResource?: string; shared: boolean; busy: boolean; save: Save;
}) {
	const [search, setSearch] = useState("");
	const [filter, setFilter] = useState("all");
	const [currentOnly, setCurrentOnly] = useState(!!initialResource);
	const [edit, setEdit] = useState<HttpField>();
	const filtered = useMemo(() => rows.filter(row =>
		(!currentOnly || row.id.slice(2) === initialResource || initialResource?.endsWith("~" + row.id.replace(":", "~"))) &&
		(filter === "all" || (filter === "hidden" ? row.hidden : row.overridden)) && matchesField(row, search)
	), [rows, initialResource, currentOnly, filter, search]);
	return <Flex vertical gap={10}>
		<Alert showIcon type="info" title={shared
			? "隐藏的共享值显示为加密数据。个人覆盖仅自己使用，重置后跟随共享值。"
			: "发布前请检查凭据、脚本和示例。隐藏后接收人只能看到加密数据，可设置个人覆盖。"} />
		<Flex gap={10} align="center" wrap>
			<Input allowClear style={{flex: 1, minWidth: 180}} placeholder="搜索路径、字段或参数名" value={search} onChange={e => setSearch(e.target.value)} />
			<Select value={filter} onChange={setFilter} options={[
				{value: "all", label: "全部字段"}, {value: "hidden", label: "仅隐藏字段"},
				...(shared ? [{value: "overrides", label: "仅个人覆盖"}] : [])
			]} />
			{initialResource && <Checkbox checked={currentOnly} onChange={e => setCurrentOnly(e.target.checked)}>仅当前资源</Checkbox>}
		</Flex>
		<Table size="small" rowKey="key" tableLayout="fixed" dataSource={filtered} scroll={{x: 740, y: "41vh"}}
			pagination={{defaultPageSize: 20, showTotal: total => total + " 个字段"}} columns={[
				{title: "路径", dataIndex: "path", render: path => path.join(" / ")},
				{title: "字段", render: (_, row) => fieldLabel(row)},
				{title: shared ? "共享值" : "工作区值", ellipsis: true, render: (_, row) =>
					shared && row.hidden ? <Tag>加密数据</Tag> : display(shared ? row.sharedValue : row.value)},
				{title: "个人值", hidden: !shared, ellipsis: true, render: (_, row) =>
					row.overridden ? display(row.value) : <Typography.Text type="secondary">跟随共享值</Typography.Text>},
				{title: shared ? "个人覆盖" : "可见性", width: 152, render: (_, row) => shared ?
					<Flex gap={6}>
						<Button size="small" onClick={() => setEdit(row)}>{row.overridden ? "编辑" : "覆盖"}</Button>
						{row.overridden && <Popconfirm title="清除个人覆盖并跟随共享值？" onConfirm={() => save(row)}>
							<Button size="small">重置</Button>
						</Popconfirm>}
					</Flex> :
					<Flex gap={4} align="center">
						<Tag color={row.hidden ? "orange" : "green"}>{row.hidden ? "隐藏" : "可见"}</Tag>
						<Popconfirm title={row.hidden ? "允许接收人查看此字段的原值？" : "隐藏此字段的共享值？"} onConfirm={() => save(row)}>
							<Button size="small">{row.hidden ? "设为可见" : "隐藏"}</Button>
						</Popconfirm>
					</Flex>}
			]} />
		{edit && <OverrideEditor row={edit} save={save} busy={busy} close={() => setEdit(undefined)} />}
	</Flex>;
}
