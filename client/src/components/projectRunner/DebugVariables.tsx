import {useEffect, useState} from "react";
import {Button, Flex, Input, Modal, Typography} from "antd";
import {CaretDownOutlined, CaretRightOutlined, DeleteOutlined} from "@ant-design/icons";
import {debug, type Variable} from "./debugApi";

function literalJson(value: string) {
	try {
		let parsed = JSON.parse(value);
		if (typeof parsed === "string") parsed = JSON.parse(parsed);
		if (parsed && typeof parsed === "object") return JSON.stringify(parsed, null, 2);
	} catch {return undefined;}
}

function JsonView({id, variable}: {id?: string; variable: Variable}) {
	const [open, setOpen] = useState(false);
	const [error, setError] = useState("");
	const [json, setJson] = useState(() => literalJson(variable.value));
	const objectId = variable.objectId;
	if (!json && !(id && objectId)) return null;
	async function view() {
		setOpen(true);
		if (json || !id || !objectId) return;
		setError("");
		const response = await debug(id, "json", {objectId});
		if (response.success) setJson(JSON.stringify(response.result, null, 2));
		else setError(response.message);
	}
	return <>
		<Button size="small" type="link" onClick={view}>JSON</Button>
		<Modal title={objectId ? "JSON 预览（最多 3 层）" : "JSON"} open={open} onCancel={() => setOpen(false)} footer={null} width={720}>
			{error ? <Typography.Text type="danger">{error}</Typography.Text> : json ?
				<Typography.Paragraph copyable style={{maxHeight: "65vh", overflow: "auto", whiteSpace: "pre-wrap", fontFamily: "monospace"}}>{json}</Typography.Paragraph> : "正在读取…"}
		</Modal>
	</>;
}

export function Value({id, variable}: {id?: string; variable: Variable}) {
	const {objectId, name, value, type} = variable;
	const [expanded, setExpanded] = useState(false);
	const [items, setItems] = useState<Variable[]>([]);
	const [more, setMore] = useState(true);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	async function load() {
		if (!id || !objectId || loading) return;
		setLoading(true);
		const response = await debug(id, "expand", {objectId, offset: items.length});
		setLoading(false);
		setError(response.success ? "" : response.message);
		if (response.success) {
			setItems(previous => previous.concat(response.result));
			setMore(response.result.length >= 50);
		}
	}
	return <div style={{overflowWrap: "anywhere", font: "13px/1.8 monospace"}}>
		{id && objectId && <Button type="text" size="small" loading={loading} aria-label={(expanded ? "收起 " : "展开 ") + name}
			icon={expanded ? <CaretDownOutlined /> : <CaretRightOutlined />} onClick={() => {
				setExpanded(!expanded);
				if (!expanded && !items.length && more) void load();
			}} />}
		<strong>{name}</strong> <Typography.Text type="secondary" title={type} style={{fontSize: 12}}>{type.split(".").pop()}</Typography.Text>
		{" = "}<span style={{whiteSpace: "pre-wrap"}}>{value}</span>
		<JsonView id={id} variable={variable} />
		{expanded && <div style={{paddingLeft: 14}}>
			<Variables id={id} items={items} />
			{error && <Typography.Text type="danger">{error}</Typography.Text>}
			{more && !loading && <Button size="small" onClick={load}>{error ? "重试" : "加载更多"}</Button>}
			{!more && !items.length && <Typography.Text type="secondary">无字段</Typography.Text>}
		</div>}
	</div>;
}

export function Variables({id, items}: {id?: string; items: Variable[]}) {
	return items.map((variable, i) => <Value key={i} id={id} variable={variable} />);
}

type Context = {id: string; thread: string; frame: string};

function Evaluation({context, expression}: {context: Context; expression: string}) {
	const [result, setResult] = useState<AppClient.Result<Variable>>();
	const {id, thread, frame} = context;
	useEffect(() => {
		let stale = false;
		void debug(id, "evaluate", {thread, frame, expression}).then(response => {
			if (!stale) setResult(response);
		});
		return () => {stale = true;};
	}, [id, thread, frame, expression]);
	return !result ? "求值中…" : result.success ? <Value id={id} variable={result.result} />
		: <Typography.Text type="danger">{expression} · {result.message}</Typography.Text>;
}

export function Watches({context, expressions, change}: {
	context?: Context;
	expressions: string[];
	change: (expressions: string[]) => void;
}) {
	const [text, setText] = useState("");
	function add() {
		const expression = text.trim();
		if (!expression) return;
		change(Array.from(new Set([...expressions, expression])));
		setText("");
	}
	return <>
		<Flex gap={4}>
			<Input size="small" placeholder="表达式，如 order.id" value={text} onChange={e => setText(e.target.value)} onPressEnter={add} />
			<Button size="small" disabled={!text.trim()} onClick={add}>监视</Button>
		</Flex>
		{expressions.map(expression => <Flex key={expression} justify="space-between" align="start">
			{context ? <Evaluation context={context} expression={expression} /> : <span style={{overflowWrap: "anywhere"}}>{expression}</span>}
			<Button size="small" type="text" icon={<DeleteOutlined />} aria-label={"移除监视 " + expression}
				onClick={() => change(expressions.filter(item => item !== expression))} />
		</Flex>)}
	</>;
}
