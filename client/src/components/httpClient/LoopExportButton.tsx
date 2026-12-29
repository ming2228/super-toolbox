import {useEffect, useRef, useState} from "react";
import {Alert, Button, Checkbox, Flex, Input, Modal, Progress, Radio, Typography, message} from "antd";
import {canUseLocalExports} from "../../http/apiBase.ts";
import httpClient from "../../http/httpClient.ts";
import {saveDownload} from "../../utils/saveDownload.ts";
import {useJsonExportImport} from "../../utils/useJsonExportImport.ts";
import {exportGaps, loopExportPaths, loopWorkbook, loopJson, type JsonMode} from "./LoopExport.ts";

export function LoopExportButton({runId, completed, onImported}: {runId: string; completed: number; onImported: () => void}) {
	const importJson = useJsonExportImport();
	const [open, setOpen] = useState(false);
	const [format, setFormat] = useState<"Excel" | "JSON">("Excel");
	const [mode, setMode] = useState<JsonMode>("body");
	const [arrayPath, setArrayPath] = useState("$");
	const [pretty, setPretty] = useState(true);
	const [skipFailed, setSkipFailed] = useState(true);
	const excel = format === "Excel";
	const ext = excel ? "xlsx" : "json";
	const [itemFields, setItemFields] = useState("");
	const [fields, setFields] = useState("");
	const [includeBody, setIncludeBody] = useState(true);
	const [error, setError] = useState("");
	const [progress, setProgress] = useState<{done: number; total: number} | null>(null);
	const [saving, setSaving] = useState<"保存中" | "导入中" | null>(null);
	const job = useRef<AbortController | null>(null);
	useEffect(() => () => job.current?.abort(), []);

	async function start(target: "download" | "editor") {
		if (job.current || (target === "editor" && !canUseLocalExports())) return;
		const controller = new AbortController();
		job.current = controller;
		const {signal} = controller;
		setError("");
		try {
			const paths = loopExportPaths(excel || mode === "fields" ? fields : mode === "merge" ? arrayPath : "");
			const itemPaths = !excel && mode === "merge" ? loopExportPaths(itemFields) : [];
			setProgress({done: 0, total: completed});
			const snapshot = await httpClient.getLoopIterations(runId, completed, signal);
			if (!snapshot.success) throw new Error(snapshot.message);
			const gaps = await exportGaps(runId, completed, snapshot.result, async page => {
				const result = await httpClient.getLoopResults(runId, page, 100, signal);
				if (!result.success) throw new Error(result.message);
				return result.result;
			}, signal);
			signal.throwIfAborted();
			const source = {
				gaps,
				count: completed, signal,
				progress: (done: number) => setProgress({done, total: completed})
			};
			const read = async (iteration: number) => {
				const result = await httpClient.getLoopResult(runId, iteration, signal);
				if (!result.success) throw new Error(`第 ${iteration} 轮读取失败：${result.message}`);
				return result.result;
			};
			const readBody = async (iteration: number) => {
				const result = await httpClient.getLoopBody(runId, iteration, signal);
				if (!result.success) throw new Error(`第 ${iteration} 轮读取失败：${result.message}`);
				return result.result;
			};
			const output = excel
				? {blob: await loopWorkbook({...source, read, paths, includeBody}), size: completed, skipped: 0}
				: await loopJson({...source, read: readBody, paths, itemPaths, mode, pretty, skipFailed});
			signal.throwIfAborted();
			const filename = `http-loop-${runId}-${completed}.${ext}`;
			if (target === "editor") {
				setSaving("导入中");
				await importJson(output.blob, filename);
				setOpen(false);
				onImported();
				return;
			}
			setSaving("保存中");
			const result = await saveDownload(output.blob, filename);
			if (result === "failed") throw new Error("文件保存失败，请重试");
			const action = result === "saved" ? `${format} 已保存` : `已发起 ${format} 下载`;
			message.success(`${action}，共 ${output.size} 条` + (output.skipped ? `，跳过 ${output.skipped} 轮` : ""));
			setOpen(false);
		} catch (e) {
			if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
		} finally {
			if (job.current === controller) {
				job.current = null;
				setProgress(null);
				setSaving(null);
			}
		}
	}

	return <>
		<Button size="small" disabled={!completed} onClick={() => {setError(""); setOpen(true);}}>导出结果</Button>
		<Modal open={open} title="导出循环结果" okText={`导出 .${ext}`}
			// Modal 的 confirmLoading 会拦截取消，生成文件时只让按钮显示加载状态。
			confirmLoading={false} okButtonProps={{loading: !!progress}}
			footer={excel || !canUseLocalExports() ? undefined : buttons => <>{buttons}
				<Button loading={!!progress} onClick={() => void start("editor")}>导入 JSON 编辑器</Button>
			</>}
			cancelText={progress ? "取消导出" : "取消"} cancelButtonProps={{disabled: !!saving}}
			closable={!saving} keyboard={!saving} onOk={() => void start("download")}
			onCancel={() => {
				if (saving) return;
				job.current?.abort();
				job.current = null;
				setProgress(null);
				setOpen(false);
			}}>
			<Flex vertical gap={12}>
				<Radio.Group aria-label="导出格式" optionType="button" buttonStyle="solid" value={format}
					disabled={!!progress} options={["Excel", "JSON"]} onChange={e => {setFormat(e.target.value); setError("");}}/>
				<Typography.Text>导出前 {progress?.total ?? completed} 轮已结束的结果，按执行顺序排列。{excel && "每轮一行，包含失败和终止记录。"}</Typography.Text>
				{!excel && <Radio.Group aria-label="JSON 导出方式" value={mode} disabled={!!progress}
					onChange={e => {setMode(e.target.value); setError("");}}
					options={[{label:"完整响应",value:"body"},{label:"指定字段",value:"fields"},{label:"合并数组",value:"merge"}]}/>}
				{(excel || mode !== "body") && <Typography.Text type="secondary">所有路径必须以 $ 开头。$ 代表根对象或根数组，支持 $.0.result、$[0].result 和 $[0]result。</Typography.Text>}
				{(excel || mode === "fields") && <>
					<label>{excel ? "响应 JSON 字段（可选，每行一列）" : "响应 JSON 字段（每行一个路径）"}
						<Input.TextArea value={fields} disabled={!!progress} onChange={e => setFields(e.target.value)}
							placeholder={"$.result\n$.result.list[0].a"} rows={4}/>
					</label>
					<Typography.Text type="secondary">{excel ? "字段提取失败时显示“提取失败”，对象或数组按 JSON 保存。正文或变量过长时拆分到续列。" : "单个路径直接返回原值，多个路径按路径名组成对象。提取失败填 null。"}</Typography.Text>
				</>}
				{excel ? <>
					<Checkbox checked={includeBody} disabled={!!progress} onChange={e => setIncludeBody(e.target.checked)}>包含响应正文</Checkbox>
					<Alert type="warning" showIcon title="文件包含发送前和后置变量，请留意变量和响应中的敏感数据。"/>
				</> : <>
					{mode === "merge" && <>
						<label>数组路径<Input value={arrayPath} disabled={!!progress} onChange={e => setArrayPath(e.target.value)} placeholder="$.data.items"/></label>
						<Typography.Text type="secondary">根数组填 $，嵌套数组填对应路径，例如 $.data.items。按轮次拼接，保留重复项。</Typography.Text>
						<label>数组元素字段（可选，每行一个路径）
							<Input.TextArea rows={3} value={itemFields} disabled={!!progress}
								onChange={e => setItemFields(e.target.value)} placeholder={"$.id\n$.customer.name\n$.amount"}/>
						</label>
						<Typography.Text type="secondary">留空保留完整元素。单个路径直接返回原值，多个路径组成对象。提取失败填 null。此处 $ 代表当前元素。</Typography.Text>
					</>}
					{mode === "body" && <Typography.Text type="secondary">每轮的 JSON 响应正文作为结果数组中的一个元素。</Typography.Text>}
					<Checkbox checked={skipFailed} disabled={!!progress} onChange={e => setSkipFailed(e.target.checked)}>跳过失败和终止的轮次</Checkbox>
					<Checkbox checked={pretty} disabled={!!progress} onChange={e => setPretty(e.target.checked)}>格式化 JSON</Checkbox>
				</>}
				{error && <Alert type="error" showIcon title={error}/>}
				{progress && <Progress percent={Math.floor(100 * progress.done / progress.total)}
					format={() => saving ?? (progress.done === progress.total ? "打包中" : `${progress.done}/${progress.total}`)}/>}
			</Flex>
		</Modal>
	</>;
}
