import {copyToClipboard} from "../../utils/utils.ts";
import {createContext, useContext, useState} from "react";
import {Button, Modal, ConfigProvider, Dropdown, Flex, Input, InputNumber, AutoComplete, Select, Typography, message} from "antd";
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
	HttpConditionExpr,
	HttpConditionGroup,
	HttpConditionLeaf,
	HttpConditionSource,
	HttpExtract,
	HttpIfBranch,
	HttpIfThen,
	HttpOp,
	HttpPrint,
	HttpRequestSummary,
	HttpSendRequestChild
} from "../../http/httpClient.ts";
import {
	encodeOpsClipboard,
	parseOpsClipboard,
	resolvePastedSendRequests,
	validatePastedOps
} from "./opsClipboard.ts";
import {asConditionGroup, emptyConditionGroup, emptyConditionLeaf, ifOpCondition, isConditionGroup} from "./conditionExpr.ts";
import {coerceIfThen, ifThenSelectOptions} from "./ifThen.ts";
import {coerceVarScope, varScopeSelectOptions, type VarScope} from "./varScopes.ts";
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
	inIfBlock?: boolean;
	/** Loadtest pre has no main-request failure; hide 视为失败. Default true. */
	allowIfThenFail?: boolean;
	allowCollectionScope?: boolean;
};

const OP_OPTIONS = [
	{value: "wait", label: "等待"},
	{value: "if", label: "判断"},
	{value: "ifBlock", label: "判断块"},
	{value: "setVar", label: "设置变量"},
	{value: "setHeader", label: "设置 Headers"},
	{value: "extract", label: "提取变量"},
	{value: "sendRequest", label: "发送请求"},
	{value: "print", label: "打印"},
	{value: "script", label: "脚本"}
];

const IF_BLOCK_TYPES = new Set<HttpOp["type"]>([
	"wait",
	"if",
	"ifBlock",
	"setVar",
	"setHeader",
	"sendRequest",
	"print",
	"script"
]);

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

function emptyWhen(phase: "pre" | "post"): HttpConditionExpr {
	return emptyConditionGroup(phase);
}

function emptyOp(type: HttpOp["type"], phase: "pre" | "post" = "post"): HttpOp {
	if (type === "wait") return {type: "wait", ms: 1000};
	if (type === "setVar") return {type: "setVar", scope: "temp", key: "", value: ""};
	if (type === "setHeader") return {type: "setHeader", key: "", value: ""};
	if (type === "extract") {
		return {type: "extract", source: "body", expr: "jsonpath", path: "$.", varKey: ""};
	}
	if (type === "sendRequest") {
		return {type: "sendRequest", requestId: "", caseId: null, ops: []};
	}
	if (type === "print") return {type: "print", message: ""};
	if (type === "if") {
		return {type: "if", then: "skipRest", cond: emptyWhen(phase)};
	}
	if (type === "ifBlock") {
		return {
			type: "ifBlock",
			branches: [{kind: "if", cond: emptyWhen(phase), ops: []}]
		};
	}
	return {type: "script", code: ""};
}

function emptyPrint(): HttpPrint {
	return {type: "status"};
}

function sendRequestChildren(op: Extract<HttpOp, {type: "sendRequest"}>): HttpSendRequestChild[] {
	if (Array.isArray(op.ops)) return op.ops;
	const out: HttpSendRequestChild[] = [];
	for (const item of op.extracts ?? []) out.push({kind: "extract", ...item});
	for (const item of op.prints ?? []) out.push({kind: "print", ...item});
	return out;
}

function persistSendChildren(
	op: Extract<HttpOp, {type: "sendRequest"}>,
	ops: HttpSendRequestChild[]
): HttpOp {
	const next: Extract<HttpOp, {type: "sendRequest"}> = {
		type: "sendRequest",
		requestId: op.requestId,
		caseId: op.caseId ?? null,
		ops
	};
	if (op.assertions?.length) next.assertions = op.assertions;
	if (op.when) next.when = op.when;
	return next;
}

function emptySendChild(kind: HttpSendRequestChild["kind"]): HttpSendRequestChild {
	if (kind === "extract") {
		return {kind: "extract", source: "custom", varKey: "", value: "", scope: "temp"};
	}
	if (kind === "print") return {kind: "print", ...emptyPrint()};
	return {
		kind: "if",
		then: "skipRest",
		cond: {join: "and", items: [{source: "status", op: "eq", value: "200"}]}
	};
}

function moveItem<T>(list: T[], index: number, dir: -1 | 1): T[] {
	const nextIndex = index + dir;
	if (nextIndex < 0 || nextIndex >= list.length) return list;
	const next = [...list];
	const [row] = next.splice(index, 1);
	next.splice(nextIndex, 0, row);
	return next;
}

function ExtractFields({
	value,
	onChange,
	showScope,
	allowCollectionScope = true
}: {
	value: HttpExtract;
	onChange: (next: HttpExtract) => void;
	showScope?: boolean;
	allowCollectionScope?: boolean;
}) {
	const varNames = useVarNames();
	const sourceOptions: {value: HttpExtract["source"]; label: string}[] = [
		{value: "body", label: "Body"},
		{value: "header", label: "Header"}
	];
	if (showScope || value.source === "custom") {
		sourceOptions.push({value: "custom", label: "自定义"});
	}
	const setSource = (source: HttpExtract["source"]) => {
		if (source === "custom") {
			onChange({
				source: "custom",
				varKey: value.varKey,
				value: value.source === "custom" ? (value.value ?? "") : "",
				scope: value.scope ?? "temp"
			});
			return;
		}
		onChange({
			source,
			expr: value.expr ?? "jsonpath",
			path: value.source === "custom" ? (source === "body" ? "$." : "") : (value.path ?? ""),
			varKey: value.varKey,
			headerName: source === "header" ? (value.headerName ?? "") : undefined,
			scope: value.scope ?? "temp"
		});
	};
	const varKeyInput = (
		<AutoComplete
			value={value.varKey}
			options={varNames.map((name) => ({value: name}))}
			placeholder="变量名，可自定义"
			onChange={(varKey: string) => onChange({...value, varKey})}
			filterOption={(input, option) =>
				String(option?.value ?? "")
					.toLowerCase()
					.includes(input.toLowerCase())
			}
			style={{width: 160}}
		/>
	);
	return (
		<Flex gap={8} wrap>
			{showScope ? (
				<Select
					value={coerceVarScope(value.scope ?? "temp", allowCollectionScope)}
					style={{width: 90}}
					options={varScopeSelectOptions(allowCollectionScope)}
					onChange={(scope: VarScope) => onChange({...value, scope})}
				/>
			) : null}
			<Select value={value.source} style={{width: 100}} options={sourceOptions} onChange={setSource} />
			{value.source === "custom" ? (
				<>
					{varKeyInput}
					<VarHintInput
						varNames={varNames}
						placeholder="值，可随意输入，可用 {{var}}"
						value={value.value ?? ""}
						onChange={(next) => onChange({...value, value: next})}
						style={{flex: 1, minWidth: 160}}
					/>
				</>
			) : (
				<>
					<Select
						value={value.expr ?? "jsonpath"}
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
						value={value.path ?? ""}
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
					{varKeyInput}
				</>
			)}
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

function ConditionLeafRow({
	value,
	onChange,
	phase
}: {
	value: HttpConditionLeaf;
	onChange: (next: HttpConditionLeaf) => void;
	phase: "pre" | "post";
}) {
	const varNames = useVarNames();
	const allowed = opsForSource(value.source);
	const showKey = value.source === "var" || value.source === "jsonpath" || value.source === "header";
	const keyPlaceholder =
		value.source === "jsonpath" ? "$.code" : value.source === "header" ? "Header 名" : "变量名";
	const valuePlaceholder =
		value.source === "url" ? "地址片段，如 /shop/（不含 query）" : "比较值，可用 {{var}}";
	return (
		<Flex gap={8} wrap align="center" style={{flex: 1}}>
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
		</Flex>
	);
}

function ConditionTreeEditor({
	value,
	onChange,
	phase,
	thenValue,
	onThenChange,
	label,
	allowIfThenFail = true
}: {
	value: HttpConditionExpr;
	onChange: (next: HttpConditionExpr) => void;
	phase: "pre" | "post";
	thenValue?: HttpIfThen;
	onThenChange?: (then: HttpIfThen) => void;
	label?: string;
	allowIfThenFail?: boolean;
}) {
	const group = asConditionGroup(value, phase);
	const setGroup = (next: HttpConditionGroup) => onChange(next);
	const updateItem = (index: number, item: HttpConditionExpr) => {
		setGroup({...group, items: group.items.map((row, i) => (i === index ? item : row))});
	};
	return (
		<Flex vertical gap={6} style={{flex: 1, borderLeft: "2px solid #333", paddingLeft: 8}}>
			<Flex gap={8} wrap align="center">
				<Typography.Text type="secondary">{label ?? (thenValue != null ? "如果" : "当")}</Typography.Text>
				<Select
					value={group.join}
					style={{width: 90}}
					options={[
						{value: "and", label: "全部"},
						{value: "or", label: "任一"}
					]}
					onChange={(join: "and" | "or") => setGroup({...group, join})}
				/>
				{thenValue != null && onThenChange ? (
					<>
						<Typography.Text type="secondary">则</Typography.Text>
						<Select
							value={coerceIfThen(thenValue, allowIfThenFail)}
							style={{width: 120}}
							options={ifThenSelectOptions(allowIfThenFail)}
							onChange={onThenChange}
						/>
					</>
				) : label ? null : (
					<Typography.Text type="secondary">时执行</Typography.Text>
				)}
				<Button size="small" type="dashed" onClick={() => setGroup({...group, items: [...group.items, emptyConditionLeaf(phase)]})}>
					添加条件
				</Button>
				<Button
					size="small"
					type="dashed"
					onClick={() => setGroup({...group, items: [...group.items, emptyConditionGroup(phase)]})}
				>
					添加分组
				</Button>
			</Flex>
			{group.items.map((item, i) => (
				<Flex key={i} gap={8} align="flex-start">
					{isConditionGroup(item) ? (
						<ConditionTreeEditor
							phase={phase}
							value={item}
							label="分组"
							onChange={(next) => updateItem(i, next)}
						/>
					) : (
						<ConditionLeafRow
							phase={phase}
							value={item}
							onChange={(next) => updateItem(i, next)}
						/>
					)}
					<Button
						type="text"
						icon={<DeleteOutlined />}
						onClick={() => setGroup({...group, items: group.items.filter((_, idx) => idx !== i)})}
					/>
				</Flex>
			))}
		</Flex>
	);
}

function branchLabel(kind: HttpIfBranch["kind"]) {
	if (kind === "if") return "如果";
	if (kind === "elseIf") return "否则如果";
	return "否则";
}

function SendRequestChildList({
	op,
	onChange,
	readOnly,
	allowIfThenFail = true,
	allowCollectionScope = true
}: {
	op: Extract<HttpOp, {type: "sendRequest"}>;
	onChange: (next: HttpOp) => void;
	readOnly?: boolean;
	allowIfThenFail?: boolean;
	allowCollectionScope?: boolean;
}) {
	const children = sendRequestChildren(op);
	const setChildren = (next: HttpSendRequestChild[]) => onChange(persistSendChildren(op, next));
	return (
		<>
			{children.map((item, i) => (
				<Flex
					key={i}
					gap={8}
					align="flex-start"
					style={{padding: 8, background: "#141414", borderRadius: 6, border: "1px solid #303030"}}
				>
					<div style={{flex: 1}}>
						{item.kind === "extract" ? (
							<>
								<Typography.Text type="secondary">设置变量</Typography.Text>
								<ExtractFields
									showScope
									allowCollectionScope={allowCollectionScope}
									value={item}
									onChange={(next) =>
										setChildren(children.map((row, idx) => (idx === i ? {kind: "extract", ...next} : row)))
									}
								/>
							</>
						) : null}
						{item.kind === "if" ? (
							<ConditionTreeEditor
								phase="post"
								label="判断"
								allowIfThenFail={allowIfThenFail}
								value={ifOpCondition(item, "post")}
								thenValue={item.then}
								onChange={(cond) =>
									setChildren(children.map((row, idx) => (idx === i ? {kind: "if", then: item.then, cond} : row)))
								}
								onThenChange={(then) =>
									setChildren(children.map((row, idx) => (idx === i && row.kind === "if" ? {...row, then} : row)))
								}
							/>
						) : null}
						{item.kind === "print" ? (
							<>
								<Typography.Text type="secondary">打印</Typography.Text>
								<PrintFields
									value={item}
									onChange={(next) =>
										setChildren(children.map((row, idx) => (idx === i ? {kind: "print", ...next} : row)))
									}
								/>
							</>
						) : null}
					</div>
					{readOnly ? null : (
						<Flex vertical>
							<Button
								type="text"
								icon={<ArrowUpOutlined />}
								disabled={i === 0}
								onClick={() => setChildren(moveItem(children, i, -1))}
							/>
							<Button
								type="text"
								icon={<ArrowDownOutlined />}
								disabled={i === children.length - 1}
								onClick={() => setChildren(moveItem(children, i, 1))}
							/>
							<Button
								type="text"
								icon={<DeleteOutlined />}
								onClick={() => setChildren(children.filter((_, idx) => idx !== i))}
							/>
						</Flex>
					)}
				</Flex>
			))}
			{readOnly ? null : (
				<Dropdown
					menu={{
						items: [
							{key: "if", label: "判断"},
							{key: "extract", label: "设置变量"},
							{key: "print", label: "打印"}
						],
						onClick: ({key}) => setChildren([...children, emptySendChild(key as HttpSendRequestChild["kind"])])
					}}
				>
					<Button size="small" type="dashed" icon={<PlusOutlined />}>
						添加步骤
					</Button>
				</Dropdown>
			)}
		</>
	);
}

function IfBlockCard({
	op,
	onChange,
	requests,
	phase,
	readOnly,
	pasteRequests,
	varNames,
	allowIfThenFail = true,
	allowCollectionScope = true
}: {
	op: Extract<HttpOp, {type: "ifBlock"}>;
	onChange: (op: HttpOp) => void;
	requests: HttpRequestSummary[];
	phase: "pre" | "post";
	readOnly?: boolean;
	pasteRequests?: HttpRequestSummary[];
	varNames: string[];
	allowIfThenFail?: boolean;
	allowCollectionScope?: boolean;
}) {
	const branches = op.branches ?? [];
	const hasElse = branches.some((b) => b.kind === "else");
	const setBranches = (next: HttpIfBranch[]) => onChange({...op, branches: next});
	const addElseIf = () => {
		const row: HttpIfBranch = {kind: "elseIf", cond: emptyWhen(phase), ops: []};
		const elseIdx = branches.findIndex((b) => b.kind === "else");
		if (elseIdx >= 0) {
			setBranches([...branches.slice(0, elseIdx), row, ...branches.slice(elseIdx)]);
			return;
		}
		setBranches([...branches, row]);
	};
	return (
		<Flex vertical gap={8}>
			{branches.map((branch, i) => (
				<Flex
					key={i}
					vertical
					gap={8}
					style={{padding: 8, background: "#141414", borderRadius: 6, border: "1px solid #303030"}}
				>
					<Flex gap={8} align="flex-start">
						<div style={{flex: 1}}>
							{branch.kind === "else" ? (
								<Typography.Text type="secondary">否则</Typography.Text>
							) : (
								<ConditionTreeEditor
									phase={phase}
									label={branchLabel(branch.kind)}
									value={branch.cond}
									onChange={(cond) =>
										setBranches(
											branches.map((row, idx) => (idx === i && row.kind !== "else" ? {...row, cond} : row))
										)
									}
								/>
							)}
						</div>
						{readOnly || i === 0 ? null : (
							<Button
								type="text"
								icon={<DeleteOutlined />}
								onClick={() => setBranches(branches.filter((_, idx) => idx !== i))}
							/>
						)}
					</Flex>
					<OpsEditor
						inIfBlock
						ops={branch.ops}
						phase={phase}
						requests={requests}
						readOnly={readOnly}
						pasteRequests={pasteRequests}
						varNames={varNames}
						allowIfThenFail={allowIfThenFail}
						allowCollectionScope={allowCollectionScope}
						onChange={(ops) =>
							setBranches(branches.map((row, idx) => (idx === i ? {...row, ops} : row)))
						}
					/>
				</Flex>
			))}
			{readOnly ? null : (
				<Flex gap={8}>
					<Button size="small" type="dashed" onClick={addElseIf}>
						添加否则如果
					</Button>
					{hasElse ? null : (
						<Button
							size="small"
							type="dashed"
							onClick={() => setBranches([...branches, {kind: "else", ops: []}])}
						>
							添加否则
						</Button>
					)}
				</Flex>
			)}
		</Flex>
	);
}

function OpRow({
	op,
	onChange,
	requests,
	phase,
	readOnly,
	inIfBlock,
	pasteRequests,
	allowIfThenFail = true,
	allowCollectionScope = true
}: {
	op: HttpOp;
	onChange: (op: HttpOp) => void;
	requests: HttpRequestSummary[];
	phase: "pre" | "post";
	readOnly?: boolean;
	inIfBlock?: boolean;
	pasteRequests?: HttpRequestSummary[];
	allowIfThenFail?: boolean;
	allowCollectionScope?: boolean;
}) {
	const varNames = useVarNames();
	const cases = requests.find((r) => r.id === (op.type === "sendRequest" ? op.requestId : ""))?.cases ?? [];
	const typeOptions = OP_OPTIONS.filter((o) => {
		if (inIfBlock && !IF_BLOCK_TYPES.has(o.value as HttpOp["type"])) return false;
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
					onChange(type !== "if" && type !== "ifBlock" && op.when ? {...next, when: op.when} : next);
				}}
			/>
			{op.type !== "if" && op.type !== "ifBlock" ? (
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
						<ConditionTreeEditor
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
				<ConditionTreeEditor
					phase={phase}
					allowIfThenFail={allowIfThenFail}
					value={ifOpCondition(op, phase)}
					thenValue={op.then}
					onChange={(cond) => onChange({type: "if", then: op.then, cond, when: op.when})}
					onThenChange={(then) => onChange({...op, then})}
				/>
			) : null}
			{op.type === "ifBlock" ? (
				<IfBlockCard
					op={op}
					onChange={onChange}
					requests={requests}
					phase={phase}
					readOnly={readOnly}
					pasteRequests={pasteRequests}
					varNames={varNames}
					allowIfThenFail={allowIfThenFail}
					allowCollectionScope={allowCollectionScope}
				/>
			) : null}
			{op.type === "setVar" ? (
				<Flex gap={8}>
					<Select
						value={coerceVarScope(op.scope, allowCollectionScope)}
						style={{width: 110}}
						options={varScopeSelectOptions(allowCollectionScope)}
						onChange={(scope: VarScope) => onChange({...op, scope})}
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
							options={requests.map((r) => ({value: r.id, label: `${r.method} ${r.name} ${r.url}`}))}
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
					<SendRequestChildList
						op={op}
						onChange={onChange}
						readOnly={readOnly}
						allowIfThenFail={allowIfThenFail}
						allowCollectionScope={allowCollectionScope}
					/>
					{(op.assertions ?? []).length > 0 ? (
						<>
							<Typography.Text type="secondary">断言</Typography.Text>
							<AssertionEditor
								assertions={op.assertions ?? []}
								onChange={(assertions) => onChange({...op, assertions})}
								readOnly={readOnly}
								varNames={varNames}
							/>
						</>
					) : null}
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
					placeholder={'写 JS，支持 await。例如：\npm.environment.set("token", "abc")\nconst res = await pm.sendRequest({method: "GET", url: "http://127.0.0.1/x"})\npm.console.log(res.text())\n// 超长整数用 9007199254740993n，精确小数用字符串构造\nconst total = decimal("0.1").plus("0.2")\npm.environment.set("total", total)'}
					onChange={(e) => onChange({...op, code: e.target.value})}
					style={{fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"}}
				/>
			) : null}
		</Flex>
	);
}

export function OpsEditor({
	ops,
	onChange,
	requests,
	phase,
	readOnly,
	pasteRequests,
	varNames = [],
	inIfBlock,
	allowIfThenFail = true,
	allowCollectionScope = true
}: Props) {
	const pasteSource = pasteRequests ?? requests;
	const [manualPaste, setManualPaste] = useState<string | null>(null);

	const copyOp = async (op: HttpOp) => {
		try {
			await copyToClipboard(encodeOpsClipboard([op], requests));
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
			setManualPaste("");
			return;
		}
		insertSteps(text);
	};

	const insertSteps = (text: string) => {
		try {
			const parsed = parseOpsClipboard(text);
			const resolved = resolvePastedSendRequests(parsed.ops, parsed.sendRefs, requests, pasteSource);
			validatePastedOps(resolved.ops, {phase, requests}, inIfBlock);
			onChange([...ops, ...resolved.ops]);
			setManualPaste(null);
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
	const stepOptions = OP_OPTIONS.filter((o) => {
		if (inIfBlock) {
			if (!IF_BLOCK_TYPES.has(o.value as HttpOp["type"])) return false;
			if (phase === "post" && o.value === "setHeader") return false;
			return true;
		}
		return (
			o.value !== "script" &&
			o.value !== "print" &&
			o.value !== "if" &&
			o.value !== "ifBlock" &&
			(phase === "post" || o.value !== "extract") &&
			(phase === "pre" || o.value !== "setHeader")
		);
	});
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
							inIfBlock={inIfBlock}
							pasteRequests={pasteSource}
							allowIfThenFail={allowIfThenFail}
							allowCollectionScope={allowCollectionScope}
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
					<Modal title="请手动粘贴步骤" open={manualPaste !== null} onCancel={() => setManualPaste(null)}
						okText="插入步骤" onOk={() => insertSteps(manualPaste ?? "")} okButtonProps={{disabled: !manualPaste?.trim()}}>
						<Input.TextArea rows={5} value={manualPaste ?? ""} onChange={e => setManualPaste(e.target.value)} />
					</Modal>
					<Button type="dashed" icon={<SnippetsOutlined />} onClick={() => void pasteOps()}>
						粘贴
					</Button>
					<Button type="dashed" icon={<FilterOutlined />} onClick={() => add("if")}>
						添加判断
					</Button>
					<Button type="dashed" icon={<FilterOutlined />} onClick={() => add("ifBlock")}>
						添加判断块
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
					placeholder={'pm.test("ok", () => { if (pm.response.code !== 200) throw new Error("fail") })\n// JSON.parse 和 pm.response.json() 自动保留大整数及高精度小数\n// pm.test("金额", () => { if (!decimal(pm.response.json().amount).eq("0.3")) throw Error("金额不符") })'}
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
