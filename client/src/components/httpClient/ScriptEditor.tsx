import {useEffect, useRef, useState} from "react";
import {Button, Flex, Input, Select, Typography} from "antd";
import type {TextAreaRef} from "antd/es/input/TextArea";
import {queue} from "../../parsing/dispatch.ts";
import type {ScriptAnalysis} from "../../parsing/httpScript.ts";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";

const check = queue(() => new Worker(new URL("../../parsing/httpScript.worker.ts", import.meta.url), {type: "module"}), 60_000);

type Props = {
	value: string;
	onChange: (value: string) => void;
	placeholder: string;
	varNames: string[];
	pre?: boolean;
	readOnly?: boolean;
};

function summary(result: ScriptAnalysis, pre?: boolean) {
	if (result.error) {
		const {line, column, message} = result.error;
		return `第 ${line} 行，第 ${column} 列 · ${message}`;
	}
	const parts = ["本地语法检查通过"];
	if (pre && result.response) parts.push("前置脚本中 pm.response 不可用");
	if (result.reads.length) parts.push(`读取变量 ${result.reads.slice(0, 4).join("、")}${result.reads.length > 4 ? "…" : ""}`);
	if (result.writes.length) parts.push(`写入变量 ${result.writes.slice(0, 4).join("、")}${result.writes.length > 4 ? "…" : ""}`);
	if (result.requests) parts.push(`${result.requests} 处请求调用`);
	if (result.tests) parts.push(`${result.tests} 处断言`);
	return parts.join(" · ");
}

export function ScriptEditor({value, onChange, placeholder, varNames, pre, readOnly}: Props) {
	const input = useRef<TextAreaRef>(null);
	const active = useKeepAliveActive();
	const [checked, setChecked] = useState<{code: string; result?: ScriptAnalysis}>();
	useEffect(() => {
		if (!active || !value.trim()) return;
		const controller = new AbortController();
		const timer = setTimeout(async () => {
			const result = await check<ScriptAnalysis>(value, controller.signal).catch(() => undefined);
			if (!controller.signal.aborted) setChecked({code: value, result});
		}, 300);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [value, active]);

	const current = checked?.code === value ? checked : undefined;
	const result = current?.result;
	function insert(name: string) {
		const area = input.current?.resizableTextArea?.textArea;
		if (!area) return;
		const snippet = `pm.environment.get(${JSON.stringify(name)})`;
		const pos = area.selectionStart + snippet.length;
		onChange(area.value.slice(0, area.selectionStart) + snippet + area.value.slice(area.selectionEnd));
		requestAnimationFrame(() => {
			area.focus();
			area.setSelectionRange(pos, pos);
		});
	}
	return (
		<Flex vertical gap={4}>
			<Input.TextArea ref={input} rows={8} value={value} placeholder={placeholder} readOnly={readOnly}
				onChange={e => onChange(e.target.value)} status={result?.error ? "warning" : undefined}
				style={{fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"}} />
			<Flex gap={8} align="center" wrap>
				{!readOnly && varNames.length > 0 && (
					<Select<string> size="small" showSearch placeholder="插入变量" value={undefined} style={{width: 140}}
						options={varNames.map(value => ({value}))} onSelect={insert} />
				)}
				<Typography.Text role="status" type={result?.error || (pre && result?.response) ? "warning" : "secondary"}
					style={{fontSize: 12, overflowWrap: "anywhere"}}>
					{result ? summary(result, pre) : current ? "本地检查不可用，仍可编辑" : ""}
				</Typography.Text>
				{result?.error && <Button size="small" type="link" onClick={() => {
					const area = input.current?.resizableTextArea?.textArea;
					area?.focus();
					area?.setSelectionRange(result.error.pos, result.error.pos + 1);
				}}>定位</Button>}
			</Flex>
		</Flex>
	);
}
