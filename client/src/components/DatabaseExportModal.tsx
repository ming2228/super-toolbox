import {useContext, useRef, useState} from "react";
import {Flex, Form, Input, InputNumber, Modal, Select, Typography, theme} from "antd";
import type {DatabaseExportTarget, ExportOptions} from "../http/databaseExport.ts";
import {DatabaseExportContext} from "./databaseExportQueue.ts";

const formats = [
	{value: "xlsx", label: "Excel (.xlsx)"},
	{value: "csv", label: "CSV (.csv)"},
	{value: "json", label: "JSON (.json)"}
];
const threads = Array.from({length: 6}, (_, i) => ({value: i + 1, label: String(i + 1)}));
const invalidName = /[\\/:*?"<>|\p{Cc}]/gu;
const extension = /\.(?:xlsx|csv|json)$/i;

export default function DatabaseExportModal({target, onClose}: {target: DatabaseExportTarget; onClose: () => void}) {
	const {input, manualLimit} = target;
	const queue = useContext(DatabaseExportContext);
	const {token} = theme.useToken();
	const [format, setFormat] = useState<ExportOptions["format"]>("xlsx");
	const [name, setName] = useState(() => target.name.replace(invalidName, "_"));
	const [limit, setLimit] = useState<number | null>(null);
	const [count, setCount] = useState(6);
	const submitted = useRef(false);
	const base = name.trim().replace(extension, "").trim();
	const validName = base.length > 0 && !/^\.+$/.test(base) && base.replace(invalidName, "") === base;
	const validLimit = limit === null || (limit > 0 && Number.isSafeInteger(limit));

	const start = () => {
		if (!queue || submitted.current || !validName || !validLimit) return;
		submitted.current = true;
		void queue.start(target, {format, threads: count, limit: limit ?? undefined}, base + "." + format);
		onClose();
	};

	return <Modal open title="导出数据" width={550} wrapClassName="database-cell-edit-controls"
		onCancel={onClose} onOk={start} okText="开始导出" okButtonProps={{disabled: !queue || !validName || !validLimit}}>
		<Flex vertical gap={12}>
			<Flex vertical gap={6}>
				<Typography.Text strong>{input.source === "query" ? "重新执行以下查询" : "重新读取以下表数据"}</Typography.Text>
				<pre className="database-edit-sql" style={{maxHeight: "18vh", padding: 10, background: token.colorFillQuaternary,
					borderRadius: token.borderRadius}}>{input.source === "query" ? input.sql :
					`${input.database}.${input.table}${input.filterColumn && input.filter ? `\n筛选条件  ${input.filterColumn} 包含「${input.filter}」` : ""}`}</pre>
				<Typography.Text type="secondary">从第一行开始导出，忽略本页表头筛选和未提交的网格草稿。</Typography.Text>
			</Flex>
			<Form component={false} layout="vertical">
				<Flex gap={12}>
					<Form.Item label="文件名" style={{flex: 1, minWidth: 0, marginBottom: 0}}
						validateStatus={validName ? undefined : "error"} help={validName ? undefined : "请输入有效的文件名"}>
						<Input aria-label="文件名" value={name} maxLength={80} suffix={`.${format}`}
							onChange={(event) => setName(event.target.value)} onBlur={() => setName(base)} />
					</Form.Item>
					<Form.Item label="格式" style={{width: 148, marginBottom: 0}}>
						<Select aria-label="格式" options={formats} value={format} onChange={setFormat} />
					</Form.Item>
				</Flex>
				<Flex gap={12}>
					<Form.Item label="导出行数上限" style={{flex: 1, minWidth: 0, marginBottom: 0}}
						validateStatus={validLimit ? undefined : "error"} help={manualLimit ? "按原 SQL 中的 LIMIT 导出" : validLimit ? undefined : "请输入正整数"}>
						<InputNumber aria-label="导出行数上限" style={{width: "100%"}} min={1} max={Number.MAX_SAFE_INTEGER}
							disabled={manualLimit} value={limit} onChange={setLimit}
							placeholder={manualLimit ? "由 SQL 指定" : "留空导出全部"} />
					</Form.Item>
					<Form.Item label="线程数" style={{width: 148, marginBottom: 0}}>
						<Select aria-label="线程数" options={threads} value={count} onChange={setCount} />
					</Form.Item>
				</Flex>
			</Form>
		</Flex>
	</Modal>;
}
