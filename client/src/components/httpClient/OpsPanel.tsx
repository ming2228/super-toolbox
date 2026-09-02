import {createContext, useContext} from "react";
import {Button, ConfigProvider, Dropdown, Flex, Input, InputNumber, Select, Typography, message} from "antd";
import {
	ArrowDownOutlined,
	ArrowUpOutlined,
	CodeOutlined,
	CopyOutlined,
	DeleteOutlined,
	FilterOutlined,
	PlusOutlined,
	PrinterOutlined,
	SnippetsOutlined
} from "@ant-design/icons";
import type {
	HttpAssertion,
	HttpCompareOp,
	HttpCondition,
	HttpConditionSource,
	HttpExtract,
	HttpIfThen,
	HttpOp,
	HttpPrint,
	HttpRequestSummary
} from "../../http/httpClient.ts";
import {
	encodeOpsClipboard,
	parseOpsClipboard,
	resolvePastedSendRequests,
	validatePastedOps
} from "./opsClipboard.ts";
import {VarHintInput} from "./VarHintInput.tsx";

const {TextArea} = Input;

const VarNamesCtx = createContext<string[]>([]);
function useVarNames() {
	return useContext(VarNamesCtx);
}

type Props = {
	ops: HttpOp[];
	onChange: (ops: HttpOp[]) => void;
	requests: HttpRequestSummary[];
	phase: "pre" | "post";
	readOnly?: boolean;
	pasteRequests?: HttpRequestSummary[];
	varNames?: string[];
};

const OP_OPTIONS = [
	{value: "wait", label: "等待"},
	{value: "if", label: "判断"},
	{value: "setVar", label: "设置变量"},
	{value: "setHeader", label: "设置 Headers"},
	{value: "extract", label: "提取变量"},
	{value: "sendRequest", label: "发送请求"},
	{value: "print", label: "打印"},
	{value: "script", label: "脚本"}
];

const COMPARE_OPTIONS: {value: HttpCompareOp; label: string}[] = [
	{value: "eq", label: "等于"},
	{value: "neq", label: "不等于"},
	{value: "contains", label: "包含"},
	{value: "notContains", label: "不包含"},
	{value: "exists", label: "存在"},
	{value: "notExists", label: "不存在"},
	{value: "empty", label: "为空"},
	{value: "notEmpty", label: "非空"},
	{value: "gt", label: ">"},
	{value: "gte", label: "≥"},
	{value: "lt", label: "<"},
	{value: "lte", label: "≤"}
];

const VALUELESS_OPS = new Set<HttpCompareOp>(["exists", "notExists", "empty", "notEmpty"]);

function compareOptions(ops: HttpCompareOp[]) {
	return COMPARE_OPTIONS.filter((o) => ops.includes(o.value));
}

function opsForSource(source: HttpConditionSource): HttpCompareOp[] {
	if (source === "status" || source === "time") return ["eq", "neq", "gt", "gte", "lt", "lte"];
	if (source === "body" || source === "url") {
		return ["contains", "notContains", "eq", "neq", "empty", "notEmpty"];
	}
	return COMPARE_OPTIONS.map((o) => o.value);
}

const PRE_CONDITION_SOURCES = new Set<HttpConditionSource>(["url", "var", "header"]);

const SOURCE_OPTIONS: {value: HttpConditionSource; label: string}[] = [
	{value: "url", label: "请求地址"},
	{value: "var", label: "变量"},
	{value: "header", label: "Header"},
	{value: "jsonpath", label: "JSONPath"},
	{value: "status", label: "状态码"},
	{value: "body", label: "正文"},
	{value: "time", label: "耗时"}
];

function sourcesForPhase(phase: "pre" | "post", current?: HttpConditionSource) {
	const options = SOURCE_OPTIONS.filter((s) => phase === "post" || PRE_CONDITION_SOURCES.has(s.value));
	if (current && !options.some((s) => s.value === current)) {
		const extra = SOURCE_OPTIONS.find((s) => s.value === current);
		if (extra) return [...options, extra];
	}
	return options;
}

function emptyWhen(phase: "pre" | "post"): HttpCondition {
	if (phase === "pre") return {source: "url", op: "contains", value: ""};
	return {source: "var", key: "", op: "eq", value: ""};
}

function emptyOp(type: HttpOp["type"], phase: "pre" | "post" = "post"): HttpOp {
	if (type === "wait") return {type: "wait", ms: 1000};
	if (type === "setVar") return {type: "setVar", scope: "temp", key: "", value: ""};
	if (type === "setHeader") return {type: "setHeader", key: "", value: ""};
	if (type === "extract") {
		return {type: "extract", source: "body", expr: "jsonpath", path: "$.", varKey: ""};
	}
	if (type === "sendRequest") {
		return {type: "sendRequest", requestId: "", caseId: null, extracts: [], assertions: [], prints: []};
	}
	if (type === "print") return {type: "print", message: ""};
	if (type === "if") {
		return phase === "pre"
			? {type: "if", source: "url", op: "contains", value: "", then: "skipRest"}
			: {type: "if", source: "status", op: "eq", value: "200", then: "skipRest"};
	}
	return {type: "script", code: ""};
}

function emptyExtract(): HttpExtract {
	return {source: "body", expr: "jsonpath", path: "$.", varKey: "", scope: "temp"};
}

function emptyPrint(): HttpPrint {
	return {type: "status"};
}

function ExtractFields({
	value,
	onChange,
	showScope
}: {
	value: HttpExtract;
	onChange: (next: HttpExtract) => void;
	showScope?: boolean;
}) {
	const varNames = useVarNames();
	return (
		<Flex gap={8} wrap>
			{showScope ? (
				<Select
					value={value.scope ?? "temp"}
					style={{width: 90}}
					options={[
						{value: "temp", label: "临时"},
						{value: "env", label: "环境"},
						{value: "collection", label: "集合"}
					]}
					onChange={(scope: "temp" | "env" | "collection") => onChange({...value, scope})}
				/>
			) : null}
			<Select
				value={value.source}
				style={{width: 100}}
				options={[
					{value: "body", label: "Body"},
					{value: "header", label: "Header"}
				]}
				onChange={(source: "body" | "header") => onChange({...value, source})}
			/>
			<Select
				value={value.expr}
				style={{width: 120}}
				options={[
					{value: "jsonpath", label: "JSONPath"},
					{value: "regex", label: "正则"}
				]}
				onChange={(expr: "jsonpath" | "regex") => onChange({...value, expr})}
			/>
			<VarHintInput
				varNames={varNames}
				placeholder={value.expr === "regex" ? "正则" : "$.data.id"}
				value={value.path}
				onChange={(v) => onChange({...value, path: v})}
				style={{flex: 1, minWidth: 140}}
			/>
			{value.source === "header" ? (
				<VarHintInput
					varNames={varNames}
					placeholder="Header 名"
					value={value.headerName ?? ""}
					onChange={(v) => onChange({...value, headerName: v})}
					style={{width: 140}}
				/>
			) : null}
			<VarHintInput
				varNames={varNames}
				placeholder="写入变量"
				value={value.varKey}
				onChange={(v) => onChange({...value, varKey: v})}
				style={{width: 140}}
			/>
		</Flex>
	);
}

function PrintFields({value, onChange}: {value: HttpPrint; onChange: (next: HttpPrint) => void}) {
	const varNames = useVarNames();
	return (
		<Flex gap={8} wrap>
			<Select
				value={value.type}
				style={{width: 120}}
				options={[
					{value: "status", label: "状态码"},
					{value: "time", label: "耗时"},
					{value: "body", label: "Body"},
					{value: "header", label: "Header"},
					{value: "jsonpath", label: "JSONPath"},
					{value: "text", label: "自定义"}
				]}
				onChange={(type: HttpPrint["type"]) => {
					if (type === "header") onChange({type: "header", name: ""});
					else if (type === "jsonpath") onChange({type: "jsonpath", path: "$."});
					else if (type === "text") onChange({type: "text", value: ""});
					else onChange({type});
				}}
			/>
			{value.type === "header" ? (
				<VarHintInput
					varNames={varNames}
					placeholder="Header 名"
					value={value.name}
					onChange={(v) => onChange({...value, name: v})}
					style={{flex: 1}}
				/>
			) : null}
			{value.type === "jsonpath" ? (
				<VarHintInput
					varNames={varNames}
					placeholder="$.token"
					value={value.path}
					onChange={(v) => onChange({...value, path: v})}
					style={{flex: 1}}
				/>
			) : null}
			{value.type === "text" ? (
				<VarHintInput
					varNames={varNames}
					placeholder="文本，可用 {{var}}"
					value={value.value}
					onChange={(v) => onChange({...value, value: v})}
					style={{flex: 1}}
				/>
			) : null}
		</Flex>
	);
}

function ConditionEditor({
	value,
	onChange,
	phase,
	thenValue,
	onThenChange
}: {
	value: HttpCondition;
	onChange: (next: HttpCondition) => void;
	phase: "pre" | "post";
	thenValue?: HttpIfThen;
	onThenChange?: (then: HttpIfThen) => void;
}) {
	const varNames = useVarNames();
	const allowed = opsForSource(value.source);
	const showKey = value.source === "var" || value.source === "jsonpath" || value.source === "header";
	const keyPlaceholder =
		value.source === "jsonpath" ? "$.code" : value.source === "header" ? "Header 名" : "变量名";
	const valuePlaceholder =
		value.source === "url" ? "地址片段，如 /shop/（不含 query）" : "比较值，可用 {{var}}";
	return (
		<Flex gap={8} wrap align="center">
			<Typography.Text type="secondary">{thenValue != null ? "如果" : "当"}</Typography.Text>
			<Select
				value={value.source}
				style={{width: 110}}
				options={sourcesForPhase(phase, value.source)}
				onChange={(source: HttpConditionSource) => {
					const nextOps = opsForSource(source);
					const op = nextOps.includes(value.op) ? value.op : nextOps[0];
					onChange({...value, source, op, key: source === value.source ? value.key : ""});
				}}
			/>
			{showKey ? (
				<VarHintInput
					varNames={varNames}
					placeholder={keyPlaceholder}
					value={value.key ?? ""}
					onChange={(v) => onChange({...value, key: v})}
					style={{width: 160}}
				/>
			) : null}
			<Select
				value={value.op}
				style={{width: 110}}
				options={compareOptions(allowed)}
				onChange={(op: HttpCompareOp) => onChange({...value, op})}
			/>
			{VALUELESS_OPS.has(value.op) ? null : (
				<VarHintInput
					varNames={varNames}
					placeholder={valuePlaceholder}
					value={value.value ?? ""}
					onChange={(v) => onChange({...value, value: v})}
					style={{flex: 1, minWidth: 120}}
				/>
			)}
			{thenValue != null && onThenChange ? (
				<>
					<Typography.Text type="secondary">则</Typography.Text>
					<Select
						value={thenValue}
						style={{width: 120}}
						options={[
							{value: "skipRest", label: "跳过后续"},
							{value: "fail", label: "视为失败"}
						]}
						onChange={onThenChange}
					/>
				</>
			) : (
				<Typography.Text type="secondary">时执行</Typography.Text>
			)}
		</Flex>
	);
}

function OpRow({
	op,
	onChange,
	requests,
	phase,
	readOnly
}: {
	op: HttpOp;
	onChange: (op: HttpOp) => void;
	requests: HttpRequestSummary[];
	phase: "pre" | "post";
	readOnly?: boolean;
}) {
	const varNames = useVarNames();
	const cases = requests.find((r) => r.id === (op.type === "sendRequest" ? op.requestId : ""))?.cases ?? [];
	const typeOptions = OP_OPTIONS.filter((o) => {
		if (o.value === "extract") return phase === "post" || op.type === "extract";
		if (o.value === "setHeader") return phase === "pre" || op.type === "setHeader";
		return true;
	});
	return (
		<Flex gap={8} vertical style={{marginBottom: 8, padding: 8, background: "#1f1f1f", borderRadius: 6}}>
			<Select
				value={op.type}
				style={{width: 140}}
				options={typeOptions}
				onChange={(type: HttpOp["type"]) => {
					const next = emptyOp(type, phase);
					onChange(type !== "if" && op.when ? {...next, when: op.when} : next);
				}}
			/>
			{op.type !== "if" ? (
				<Flex vertical gap={6}>
					{readOnly ? null : (
						<Button
							size="small"
							type={op.when ? "primary" : "dashed"}
							icon={<FilterOutlined />}
							onClick={() => {
								if (op.when) {
									onChange({...op, when: undefined});
								} else {
									onChange({...op, when: emptyWhen(phase)});
								}
							}}
						>
							{op.when ? "清除条件" : "添加条件"}
						</Button>
					)}
					{op.when ? (
						<ConditionEditor
							phase={phase}
							value={op.when}
							onChange={(when) => onChange({...op, when})}
						/>
					) : null}
				</Flex>
			) : null}
			{op.type === "wait" ? (
				<InputNumber
					min={0}
					max={30000}
					value={op.ms}
					addonAfter="ms"
					onChange={(v) => onChange({...op, ms: typeof v === "number" ? v : 0})}
				/>
			) : null}
			{op.type === "if" ? (
				<ConditionEditor
					phase={phase}
					value={op}
					thenValue={op.then}
					onChange={(cond) => onChange({...op, ...cond, type: "if", then: op.then})}
					onThenChange={(then) => onChange({...op, then})}
				/>
			) : null}
			{op.type === "setVar" ? (
				<Flex gap={8}>
					<Select
						value={op.scope}
						style={{width: 110}}
						options={[
							{value: "temp", label: "临时"},
							{value: "env", label: "环境"},
							{value: "collection", label: "集合"}
						]}
						onChange={(scope: "temp" | "env" | "collection") => onChange({...op, scope})}
					/>
					<VarHintInput
						varNames={varNames}
						placeholder="变量名"
						value={op.key}
						onChange={(v) => onChange({...op, key: v})}
					/>
					<VarHintInput
						varNames={varNames}
						placeholder="值，可用 {{var}}"
						value={op.value}
						onChange={(v) => onChange({...op, value: v})}
					/>
				</Flex>
			) : null}
			{op.type === "setHeader" ? (
				<Flex gap={8}>
					<VarHintInput
						varNames={varNames}
						placeholder="Header 名"
						value={op.key}
						onChange={(v) => onChange({...op, key: v})}
					/>
					<VarHintInput
						varNames={varNames}
						placeholder="值，可用 {{var}}"
						value={op.value}
						onChange={(v) => onChange({...op, value: v})}
					/>
				</Flex>
			) : null}
			{op.type === "extract" ? <ExtractFields value={op} onChange={(next) => onChange({...op, ...next, type: "extract"})} /> : null}
			{op.type === "sendRequest" ? (
				<Flex gap={8} vertical>
					<Flex gap={8}>
						<Select
							showSearch
							optionFilterProp="label"
							placeholder="请求"
							style={{flex: 1}}
							value={op.requestId || undefined}
							options={requests.map((r) => ({value: r.id, label: `${r.method} ${r.name}`}))}
							onChange={(requestId: string) => onChange({...op, requestId, caseId: null})}
						/>
						<Select
							allowClear
							placeholder="用例（可选）"
							style={{width: 180}}
							value={op.caseId || undefined}
							options={cases.map((c) => ({value: c.id, label: c.name}))}
							onChange={(caseId: string | undefined) => onChange({...op, caseId: caseId ?? null})}
						/>
					</Flex>
					<Typography.Text type="secondary">从结果设置变量</Typography.Text>
					{(op.extracts ?? []).map((item, i) => (
						<Flex key={i} gap={8} align="flex-start">
							<div style={{flex: 1}}>
								<ExtractFields
									showScope
									value={item}
									onChange={(next) =>
										onChange({
											...op,
											extracts: (op.extracts ?? []).map((row, idx) => (idx === i ? next : row))
										})
									}
								/>
							</div>
							{readOnly ? null : (
								<Button
									type="text"
									icon={<DeleteOutlined />}
									onClick={() =>
										onChange({...op, extracts: (op.extracts ?? []).filter((_, idx) => idx !== i)})
									}
								/>
							)}
						</Flex>
					))}
					{readOnly ? null : (
						<Button
							size="small"
							type="dashed"
							icon={<PlusOutlined />}
							onClick={() => onChange({...op, extracts: [...(op.extracts ?? []), emptyExtract()]})}
						>
							添加变量
						</Button>
					)}
					<Typography.Text type="secondary">断言</Typography.Text>
					<AssertionEditor
						assertions={op.assertions ?? []}
						onChange={(assertions) => onChange({...op, assertions})}
						readOnly={readOnly}
						varNames={varNames}
					/>
					<Typography.Text type="secondary">打印</Typography.Text>
					{(op.prints ?? []).map((item, i) => (
						<Flex key={i} gap={8} align="flex-start">
							<div style={{flex: 1}}>
								<PrintFields
									value={item}
									onChange={(next) =>
										onChange({
											...op,
											prints: (op.prints ?? []).map((row, idx) => (idx === i ? next : row))
										})
									}
								/>
							</div>
							{readOnly ? null : (
								<Button
									type="text"
									icon={<DeleteOutlined />}
									onClick={() =>
										onChange({...op, prints: (op.prints ?? []).filter((_, idx) => idx !== i)})
									}
								/>
							)}
						</Flex>
					))}
					{readOnly ? null : (
						<Button
							size="small"
							type="dashed"
							icon={<PlusOutlined />}
							onClick={() => onChange({...op, prints: [...(op.prints ?? []), emptyPrint()]})}
						>
							添加打印
						</Button>
					)}
				</Flex>
			) : null}
			{op.type === "print" ? (
				<VarHintInput
					varNames={varNames}
					placeholder="任意文本，可用 {{变量名}}，例如 token={{token}}"
					value={op.message}
					onChange={(v) => onChange({...op, message: v})}
				/>
			) : null}
			{op.type === "script" ? (
				<TextArea
					rows={8}
					value={op.code}
					placeholder={'写 JS，支持 await。例如：\npm.environment.set("token", "abc")\nconst res = await pm.sendRequest({method: "GET", url: "http://127.0.0.1/x"})\npm.console.log(res.text())'}
					onChange={(e) => onChange({...op, code: e.target.value})}
					style={{fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"}}
				/>
			) : null}
		</Flex>
	);
}

export function OpsEditor({ops, onChange, requests, phase, readOnly, pasteRequests, varNames = []}: Props) {
	const pasteSource = pasteRequests ?? requests;

	const copyOp = async (op: HttpOp) => {
		try {
			await navigator.clipboard.writeText(encodeOpsClipboard([op], requests));
			message.success("已复制步骤");
		} catch {
			message.error("无法写入剪贴板");
		}
	};

	const pasteOps = async () => {
		let text: string;
		try {
			text = await navigator.clipboard.readText();
		} catch {
			message.error("无法读取剪贴板，请允许浏览器权限");
			return;
		}
		try {
			const parsed = parseOpsClipboard(text);
			const resolved = resolvePastedSendRequests(parsed.ops, parsed.sendRefs, requests, pasteSource);
			validatePastedOps(resolved.ops, {phase, requests});
			onChange([...ops, ...resolved.ops]);
			if (resolved.unbound.length) {
				message.warning(`已粘贴。未匹配到请求：${resolved.unbound.join("、")}，请重新选择`);
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "粘贴失败");
		}
	};

	const add = (type: HttpOp["type"]) => onChange([...ops, emptyOp(type, phase)]);
	const move = (index: number, dir: -1 | 1) => {
		const nextIndex = index + dir;
		if (nextIndex < 0 || nextIndex >= ops.length) return;
		const next = [...ops];
		const [row] = next.splice(index, 1);
		next.splice(nextIndex, 0, row);
		onChange(next);
	};
	const stepOptions = OP_OPTIONS.filter(
		(o) =>
			o.value !== "script" &&
			o.value !== "print" &&
			o.value !== "if" &&
			(phase === "post" || o.value !== "extract") &&
			(phase === "pre" || o.value !== "setHeader")
	);
	const body = (
		<div>
			{readOnly ? (
				ops.length === 0 ? (
					<Typography.Text type="secondary" style={{display: "block", marginBottom: 8}}>
						（无步骤）
					</Typography.Text>
				) : null
			) : ops.length === 0 ? (
				<Typography.Text type="secondary" style={{display: "block", marginBottom: 8}}>
					{phase === "pre"
						? "前置只能按请求地址、变量、请求头判断。可按地址发送不同的前置请求。状态码 / JSONPath / 正文 / 耗时请写在后置，或写在「发送请求」的断言里。"
						: "后置可按状态码、JSONPath、正文、耗时、变量等判断。步骤条件只影响本步骤；「判断」可跳过后续或失败。"}
				</Typography.Text>
			) : (
				<Typography.Text type="secondary" style={{display: "block", marginBottom: 8}}>
					{phase === "pre"
						? "前置条件：请求地址会先替换变量，再去掉 ? 后面的 query，只比较路径；也可按变量 / 请求头判断。"
						: "后置条件：状态码 / JSONPath / 正文 / 耗时针对当前响应；若本栏里发过请求，则针对最近一次发送请求。"}
				</Typography.Text>
			)}
			{ops.map((op, i) => (
				<Flex key={i} gap={8} align="flex-start">
					<div style={{flex: 1}}>
						<OpRow
							op={op}
							phase={phase}
							requests={requests}
							readOnly={readOnly}
							onChange={(next) => onChange(ops.map((row, idx) => (idx === i ? next : row)))}
						/>
					</div>
					{readOnly ? null : (
						<Flex vertical>
							<Button
								type="text"
								icon={<ArrowUpOutlined />}
								disabled={i === 0}
								onClick={() => move(i, -1)}
							/>
							<Button
								type="text"
								icon={<ArrowDownOutlined />}
								disabled={i === ops.length - 1}
								onClick={() => move(i, 1)}
							/>
							<Button
								type="text"
								icon={<CopyOutlined />}
								title="复制步骤"
								aria-label="复制步骤"
								onClick={() => void copyOp(op)}
							/>
							<Button
								type="text"
								icon={<DeleteOutlined />}
								onClick={() => onChange(ops.filter((_, idx) => idx !== i))}
							/>
						</Flex>
					)}
				</Flex>
			))}
			{readOnly ? null : (
				<Flex gap={8}>
					<Dropdown
						menu={{
							items: stepOptions.map((o) => ({
								key: o.value,
								label: o.label
							})),
							onClick: ({key}) => add(key as HttpOp["type"])
						}}
					>
						<Button type="dashed" icon={<PlusOutlined />}>
							添加步骤
						</Button>
					</Dropdown>
					<Button type="dashed" icon={<SnippetsOutlined />} onClick={() => void pasteOps()}>
						粘贴
					</Button>
					<Button type="dashed" icon={<FilterOutlined />} onClick={() => add("if")}>
						添加判断
					</Button>
					<Button type="dashed" icon={<PrinterOutlined />} onClick={() => add("print")}>
						添加打印
					</Button>
					<Button type="dashed" icon={<CodeOutlined />} onClick={() => add("script")}>
						添加脚本
					</Button>
				</Flex>
			)}
		</div>
	);
	const wrapped = readOnly ? <ConfigProvider componentDisabled>{body}</ConfigProvider> : body;
	return <VarNamesCtx.Provider value={varNames}>{wrapped}</VarNamesCtx.Provider>;
}

function emptyAssertion(type: HttpAssertion["type"]): HttpAssertion {
	if (type === "status") return {type: "status", op: "eq", value: 200};
	if (type === "time") return {type: "time", op: "lt", ms: 1000};
	if (type === "jsonpath") return {type: "jsonpath", path: "$.", op: "exists"};
	if (type === "header") return {type: "header", name: "", op: "eq", value: ""};
	if (type === "bodyContains") return {type: "bodyContains", op: "contains", value: ""};
	if (type === "var") return {type: "var", key: "", op: "eq", value: ""};
	return {type: "script", code: ""};
}

const ASSERT_OPTIONS = [
	{value: "status", label: "状态码"},
	{value: "time", label: "耗时"},
	{value: "jsonpath", label: "JSONPath"},
	{value: "header", label: "Header"},
	{value: "bodyContains", label: "正文"},
	{value: "var", label: "变量"},
	{value: "script", label: "脚本"}
];

const STATUS_OPS: HttpCompareOp[] = ["eq", "neq", "gt", "gte", "lt", "lte"];
const TIME_OPS: HttpCompareOp[] = ["lt", "gt", "lte", "gte"];
const HEADER_OPS: HttpCompareOp[] = [
	"eq",
	"neq",
	"contains",
	"notContains",
	"exists",
	"notExists",
	"empty",
	"notEmpty"
];
const BODY_OPS: HttpCompareOp[] = ["contains", "notContains", "eq", "neq", "empty", "notEmpty"];

function AssertionRow({
	item,
	onChange
}: {
	item: HttpAssertion;
	onChange: (item: HttpAssertion) => void;
}) {
	const varNames = useVarNames();
	return (
		<Flex gap={8} vertical style={{marginBottom: 8, padding: 8, background: "#1f1f1f", borderRadius: 6}}>
			<Select
				value={item.type}
				style={{width: 140}}
				options={ASSERT_OPTIONS}
				onChange={(type: HttpAssertion["type"]) => onChange(emptyAssertion(type))}
			/>
			{item.type === "status" ? (
				<Flex gap={8}>
					<Select
						value={item.op}
						style={{width: 110}}
						options={compareOptions(STATUS_OPS)}
						onChange={(op: (typeof item)["op"]) => onChange({...item, op})}
					/>
					<InputNumber value={item.value} onChange={(v) => onChange({...item, value: typeof v === "number" ? v : 0})} />
				</Flex>
			) : null}
			{item.type === "time" ? (
				<Flex gap={8}>
					<Select
						value={item.op}
						style={{width: 110}}
						options={compareOptions(TIME_OPS)}
						onChange={(op: (typeof item)["op"]) => onChange({...item, op})}
					/>
					<InputNumber
						min={0}
						value={item.ms}
						addonAfter="ms"
						onChange={(v) => onChange({...item, ms: typeof v === "number" ? v : 0})}
					/>
				</Flex>
			) : null}
			{item.type === "jsonpath" ? (
				<Flex gap={8}>
					<VarHintInput
						varNames={varNames}
						placeholder="$.data.id"
						value={item.path}
						onChange={(v) => onChange({...item, path: v})}
					/>
					<Select
						value={item.op}
						style={{width: 110}}
						options={COMPARE_OPTIONS}
						onChange={(op: HttpCompareOp) => onChange({...item, op})}
					/>
					{VALUELESS_OPS.has(item.op) ? null : (
						<VarHintInput
							varNames={varNames}
							placeholder="期望值，可用 {{var}}"
							value={item.value ?? ""}
							onChange={(v) => onChange({...item, value: v})}
						/>
					)}
				</Flex>
			) : null}
			{item.type === "header" ? (
				<Flex gap={8}>
					<VarHintInput
						varNames={varNames}
						placeholder="Header 名"
						value={item.name}
						onChange={(v) => onChange({...item, name: v})}
					/>
					<Select
						value={item.op}
						style={{width: 110}}
						options={compareOptions(HEADER_OPS)}
						onChange={(op: HttpCompareOp) => onChange({...item, op})}
					/>
					{VALUELESS_OPS.has(item.op) ? null : (
						<VarHintInput
							varNames={varNames}
							placeholder="期望值，可用 {{var}}"
							value={item.value ?? ""}
							onChange={(v) => onChange({...item, value: v})}
						/>
					)}
				</Flex>
			) : null}
			{item.type === "bodyContains" ? (
				<Flex gap={8}>
					<Select
						value={item.op ?? "contains"}
						style={{width: 110}}
						options={compareOptions(BODY_OPS)}
						onChange={(op: NonNullable<(typeof item)["op"]>) => onChange({...item, op})}
					/>
					{VALUELESS_OPS.has(item.op ?? "contains") ? null : (
						<VarHintInput
							varNames={varNames}
							placeholder="期望值，可用 {{var}}"
							value={item.value ?? ""}
							onChange={(v) => onChange({...item, value: v})}
						/>
					)}
				</Flex>
			) : null}
			{item.type === "var" ? (
				<Flex gap={8}>
					<VarHintInput
						varNames={varNames}
						placeholder="变量名"
						value={item.key}
						onChange={(v) => onChange({...item, key: v})}
					/>
					<Select
						value={item.op}
						style={{width: 110}}
						options={COMPARE_OPTIONS}
						onChange={(op: HttpCompareOp) => onChange({...item, op})}
					/>
					{VALUELESS_OPS.has(item.op) ? null : (
						<VarHintInput
							varNames={varNames}
							placeholder="期望值，可用 {{var}}"
							value={item.value ?? ""}
							onChange={(v) => onChange({...item, value: v})}
						/>
					)}
				</Flex>
			) : null}
			{item.type === "script" ? (
				<TextArea
					rows={8}
					value={item.code}
					placeholder={'pm.test("ok", () => { if (pm.response.code !== 200) throw new Error("fail") })'}
					onChange={(e) => onChange({...item, code: e.target.value})}
					style={{fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"}}
				/>
			) : null}
		</Flex>
	);
}

export function AssertionEditor({
	assertions,
	onChange,
	readOnly,
	varNames = []
}: {
	assertions: HttpAssertion[];
	onChange: (next: HttpAssertion[]) => void;
	readOnly?: boolean;
	varNames?: string[];
}) {
	const add = (type: HttpAssertion["type"]) => onChange([...assertions, emptyAssertion(type)]);
	return (
		<VarNamesCtx.Provider value={varNames}>
			<div>
				{assertions.length === 0 ? (
					<Typography.Text type="secondary" style={{display: "block", marginBottom: 8}}>
						{readOnly
							? "（无断言）"
							: "可添加可视化断言（等于、包含、存在、为空等），或点「添加脚本」用 pm.test 写断言。"}
					</Typography.Text>
				) : null}
				{assertions.map((item, i) => (
					<Flex key={i} gap={8} align="flex-start">
						<div style={{flex: 1}}>
							<AssertionRow
								item={item}
								onChange={(next) => onChange(assertions.map((row, idx) => (idx === i ? next : row)))}
							/>
						</div>
						{readOnly ? null : (
							<Button
								type="text"
								icon={<DeleteOutlined />}
								onClick={() => onChange(assertions.filter((_, idx) => idx !== i))}
							/>
						)}
					</Flex>
				))}
				{readOnly ? null : (
					<Flex gap={8}>
						<Dropdown
							menu={{
								items: ASSERT_OPTIONS.filter((o) => o.value !== "script").map((o) => ({
									key: o.value,
									label: o.label
								})),
								onClick: ({key}) => add(key as HttpAssertion["type"])
							}}
						>
							<Button type="dashed" icon={<PlusOutlined />}>
								添加断言
							</Button>
						</Dropdown>
						<Button type="dashed" icon={<CodeOutlined />} onClick={() => add("script")}>
							添加脚本
						</Button>
					</Flex>
				)}
			</div>
		</VarNamesCtx.Provider>
	);
}
