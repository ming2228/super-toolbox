import {filterSummary} from "./databaseTableFilter.ts";
import {useContext, useRef, useState} from "react";
import {Checkbox, Flex, Form, Input, InputNumber, Modal, Radio, Select, Typography, theme} from "antd";
import type {DatabaseExportTarget, ExportOptions, ExportPlan} from "../http/databaseExport.ts";
import DatabaseExportFields from "./DatabaseExportFields.tsx";
import {exportColumns, type Draft} from "./databaseExportPlan.ts";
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
	const {input, manualLimit, grid} = target;
	const filter = input.source === "table" && filterSummary(input);
	const queue = useContext(DatabaseExportContext);
	const {token} = theme.useToken();
	const [format, setFormat] = useState<ExportOptions["format"]>("xlsx");
	const [name, setName] = useState(() => target.name.replace(invalidName, "_"));
	const [limit, setLimit] = useState<number | null>(null);
	const [count, setCount] = useState(6);
	const [draft, setDraft] = useState<Draft[]>(grid?.columns ?? []);
	const [discardFilterErrors, setDiscardFilterErrors] = useState(true);
	const [keepTransformErrors, setKeepTransformErrors] = useState(false);
	const [limitBy, setLimitBy] = useState<ExportPlan["limitBy"]>("filtered");
	const plan = grid && exportColumns(grid, draft);
	const exportPlan = grid && plan ? {fields:grid.fields, columns:plan.columns, limitBy, discardFilterErrors, keepTransformErrors} : undefined;
	const submitted = useRef(false);
	const base = name.trim().replace(extension, "").trim();
	const validName = base.length > 0 && !/^\.+$/.test(base) && base.replace(invalidName, "") === base;
	const validLimit = limit === null || (limit > 0 && Number.isSafeInteger(limit));
	const disabled = !queue || !validName || !validLimit || Boolean(plan?.error);

	const start = () => {
		if (!queue || submitted.current || disabled) return;
		submitted.current = true;
		void queue.start(target, {format, threads: count, limit: limit ?? undefined,
			plan: exportPlan
		}, base + "." + format);
		onClose();
	};

	return <Modal open centered title="导出数据" width={980} wrapClassName="database-cell-edit-controls"
		styles={{body:{maxHeight:"calc(100dvh - 155px)", overflowY:"auto"}}}
		onCancel={onClose} onOk={start} okText="开始导出" cancelText="取消" okButtonProps={{disabled}}>
		<Flex vertical gap={12}>
			<Flex vertical gap={6}>
				<Typography.Text strong>{input.source === "query" ? "重新执行以下查询" : "重新读取以下表数据"}</Typography.Text>
				<pre className="database-edit-sql" style={{maxHeight: "10vh", padding: 10, background: token.colorFillQuaternary,
					borderRadius: token.borderRadius}}>{input.source === "query" ? input.sql :
					`${input.database}.${input.table}${filter ? `\n筛选条件  ${filter}` : ""}`}</pre>
				<Typography.Text type="secondary">从第一行开始，按下方配置执行脚本，忽略表头原始值筛选和未提交的网格草稿。{manualLimit && "原 SQL 的 LIMIT 仍然生效。"}</Typography.Text>
				{plan?.columns.some(c => c.filter || c.transform) && <Typography.Text type="warning">
					本次筛选或转换需要在本地运行，导出期间请保持页面打开。
				</Typography.Text>}
				{format === "json" && <Typography.Text type="secondary">每行导出为一个对象，导出名称作为键，所有对象组成一个 JSON 数组。</Typography.Text>}
				{format === "csv" && <Typography.Text type="warning">
					Excel 直接打开 CSV 可能舍入长整数和高精度小数。请按文本导入，或选择 Excel（.xlsx）格式。
				</Typography.Text>}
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
				<Flex gap={12} wrap>
					<Form.Item label="导出行数上限" style={{flex: 1, minWidth: 146, marginBottom: 0}}
						validateStatus={validLimit ? undefined : "error"} help={validLimit ? undefined : "请输入正整数"}>
						<InputNumber aria-label="导出行数上限" style={{width: "100%"}} min={1} max={Number.MAX_SAFE_INTEGER}
							value={limit} onChange={setLimit} placeholder="留空导出全部" />
					</Form.Item>
					{grid && <Form.Item label="上限计算方式" style={{marginBottom:0}}>
						<Radio.Group value={limitBy} onChange={event => setLimitBy(event.target.value)}>
							<Radio value="filtered">按过滤行数</Radio>
							<Radio value="query">按查询行数</Radio>
						</Radio.Group>
					</Form.Item>}
					<Form.Item label="最大线程数" style={{width: 148, marginBottom: 0}}>
						<Select aria-label="最大线程数" options={threads} value={count} onChange={setCount} />
					</Form.Item>
				</Flex>
			</Form>
			{grid && plan && exportPlan && <>
				<Flex gap={12} align="center" wrap>
					<Checkbox checked={discardFilterErrors} onChange={event => setDiscardFilterErrors(event.target.checked)}>过滤异常时丢弃</Checkbox>
					<Checkbox checked={keepTransformErrors} onChange={event => setKeepTransformErrors(event.target.checked)}>转换异常保留原始值</Checkbox>
					{!keepTransformErrors && <Typography.Text type="secondary">转换异常按数据库 NULL 处理{format === "json" ? "（null）" : "（留空）"}</Typography.Text>}
				</Flex>
				<DatabaseExportFields grid={grid} draft={draft} plan={plan} exportPlan={exportPlan} onChange={setDraft} />
			</>}
		</Flex>
	</Modal>;
}
