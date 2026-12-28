import {forwardRef, useEffect, useImperativeHandle, useRef, useState} from "react";
import {Alert, Button, Flex, Input, InputNumber, Pagination, Segmented, Spin, Typography, message} from "antd";
import {editLimit, MiB, type LargeJson} from "../../utils/jsonPages.ts";
import {LargeJsonDocument, type Match} from "../../utils/largeJsonDocument.ts";
import JsonEditorPanel, {type JsonEditorPanelHandle} from "./JsonEditorPanel.tsx";
import ContinuousJson from "./ContinuousJson.tsx";
import {useJsonAutosave} from "./useJsonAutosave.tsx";

export type LargeJsonHandle = {flush: () => Promise<LargeJson>};
type Props = {
	id: string; name: string; meta: LargeJson;
	onChange: (dirty: boolean, updated?: LargeJson) => void;
	onExport: () => void;
	onCreate: (text: string) => Promise<void>;
};

export default forwardRef<LargeJsonHandle, Props>(function LargeJsonPanel({id,name,meta,onChange,onExport,onCreate},ref) {
	const [doc] = useState(() => new LargeJsonDocument(id,meta));
	const readOnly = !doc.open || meta.bytes > editLimit;
	const [continuous,setContinuous] = useState(!readOnly && meta.bytes <= 100*MiB);
	const [page,setPage] = useState(0);
	const [retry,setRetry] = useState(0);
	const [content,setContent] = useState<string>();
	const [error,setError] = useState("");
	const [formatting,setFormatting] = useState(false);
	const pageEditor = useRef<JsonEditorPanelHandle>(null);
	const {queue,status,saving} = useJsonAutosave(readOnly ? undefined : id,async () => {
		await doc.writeChanges(updated => onChange(doc.dirty,updated));
	},() => pageEditor.current?.flushInput());
	const [indent,setIndent] = useState(2);
	const [query,setQuery] = useState("");
	const [focus,setFocus] = useState<Match & {seq:number}>();
	const [progress,setProgress] = useState("");
	const operation = useRef(0);
	useEffect(() => () => { ++operation.current; },[]);
	useEffect(() => {
		if (continuous) return;
		let current = true;
		setError("");
		void doc.page(page).then(text => {
			if (current) setContent(text);
		}).catch(e => { if (current) setError(e.message); });
		return () => { current = false; };
	},[doc,page,retry,continuous]);

	function edit(index:number,text:string) {
		const dirty = doc.dirty;
		doc.edit(index,text);
		queue.edit(doc.meta.bytes);
		if (focus) setFocus(undefined);
		if (progress) { ++operation.current; setProgress(""); }
		if (!dirty) onChange(true);
	}
	async function flush() {
		await queue.flush();
		return doc.meta;
	}
	useImperativeHandle(ref, () => ({flush}));

	async function switchView(next:boolean,index:number) {
		try { await flush(); } catch { return; }
		doc.setSpace(doc.space);
		setPage(index);
		setFocus(undefined);
		setContent(undefined);
		setContinuous(next);
		setRetry(v=>v+1);
	}
	async function reformat(space:number) {
		if (saving || formatting) return;
		setFormatting(true);
		try {
			await doc.reformat(space);
			if (doc.dirty) queue.edit(doc.meta.bytes);
			setIndent(space);
			setFocus(undefined);
			setContent(undefined);
			setRetry(v=>v+1);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "格式化失败");
		} finally { setFormatting(false); }
	}
	async function run(search:boolean) {
		const seq = ++operation.current;
		const report = (index:number) => {
			if (operation.current !== seq) throw new Error("已取消");
			setProgress((search ? "查找 " : "校验 ") + (index+1) + "/" + meta.parts);
		};
		let index = 0;
		try {
			if (!search) {
				for (;index<meta.parts;index++) {
					report(index);
					await doc.check(index);
				}
				if (seq === operation.current) message.success("全部数据块校验通过");
				return;
			}
			const match = await doc.find(query,focus,report);
			if (seq !== operation.current) return;
			if (!match) { message.info("未找到匹配文本"); return; }
			setFocus({...match,seq});
		} catch (e) {
			if (seq === operation.current) message.error((search ? "" : "第 " + (index+1) + " 块：") + (e instanceof Error ? e.message : "处理失败"));
		} finally {
			if (seq === operation.current) setProgress("");
		}
	}
	const disabled = !!progress || saving || formatting;
	return <Flex vertical gap="small" className="flex-1" style={{minWidth:0,minHeight:0}}>
		<Flex align="center" gap="small" wrap>
			<Typography.Text strong ellipsis={{tooltip:name}} style={{maxWidth:260}}>{name}</Typography.Text>
			<Typography.Text type="secondary">{(meta.bytes/MiB).toFixed(1)} MiB</Typography.Text>
			{!readOnly && <Segmented options={["完整模式","分页模式"]} disabled={disabled}
				value={continuous ? "完整模式" : "分页模式"}
				onChange={value => void switchView(value === "完整模式",focus?.index ?? page)}/>}
			{!continuous && <Pagination size="small" showSizeChanger={false} showQuickJumper={meta.parts > 10}
				locale={{jump_to:"跳至",page:"页"}} pageSize={1} total={meta.parts} current={page+1}
				disabled={disabled} onChange={value => void switchView(false,value-1)}/>}
			{!readOnly && status}
			<Button onClick={onExport} disabled={disabled}>导出完整文件</Button>
		</Flex>
		{continuous ? <>
			<Flex align="center" gap="small" wrap>
				<Input.Search style={{width:270}} placeholder="全文查找（区分大小写）" enterButton="查找下一个"
					value={query} allowClear disabled={disabled}
					onChange={e=>{setQuery(e.target.value);setFocus(undefined);}}
					onSearch={() => {if (query && !disabled) void run(true);}}/>
				<Button disabled={disabled} onClick={()=>void run(false)}>校验全文</Button>
				<InputNumber aria-label="缩进空格" style={{width:68}} min={0} max={10} precision={0} value={indent}
					onChange={v=>setIndent(v ?? 2)}/>
				<Button disabled={disabled} onClick={()=>void reformat(indent)}>格式化</Button>
				{progress && <Button onClick={()=>{++operation.current;setProgress("");}}>取消{progress}</Button>}
				<Typography.Text type="secondary">按需加载，跨块分隔符受保护{meta.object ? "，请保留顶层字段名" : ""}</Typography.Text>
			</Flex>
			<ContinuousJson key={retry} parts={meta.parts} array={meta.array} load={index=>doc.inner(index)}
				onEdit={(index,text)=>edit(index,doc.wrap(text))} focus={focus}/>
		</> : <>
			<Typography.Text type="secondary">
				{!doc.open ? "原文按字节分段，单段可能不是完整 JSON。" : readOnly ? "超过 200 MiB，仅支持分页查看和导出。" :
					"仅编辑当前页，切换页或文件时自动保存。" + (meta.object ? "请保留顶层字段名。" : "")}
			</Typography.Text>
			{error ? <Alert type="error" title={error} action={<Button onClick={() => setRetry(v=>v+1)}>重试</Button>}/> :
				content === undefined ? <Spin/> : readOnly ?
					<pre style={{overflow:"auto",whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{content}</pre> :
					<JsonEditorPanel key={page} ref={pageEditor} paged fileId={id + "-" + page} fileName={name} initialContent={content}
						initialMode="text" onCreate={onCreate} onChange={value => edit(page,value)}
						pageIndent={doc.space} onPageFormat={space=>void reformat(space)}/>}
		</>}
	</Flex>;
});
