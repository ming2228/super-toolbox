import {useMemo,useState} from "react";
import {Button,Empty,Flex,Input,Modal,Popover,Typography,theme} from "antd";
import {DownOutlined,SearchOutlined} from "@ant-design/icons";
import {languages,type Language} from "./scriptEngine.ts";
import {documentExamples,type Example,type ExampleStage,type Variable} from "../../utils/jsonExamples.ts";

const descriptions={
	item:"当前数组元素，可使用样本中的字段。",
	index:"元素在原数组中的位置，从 0 开始。过滤和排序后仍使用原始位置。",
	length:"原数组的元素总数，过滤后不变。",
	key:"当前对象的键名，类型为字符串。对象只能按键名排序。",
	value:"当前键对应的原始值，可使用样本中的字段。"
};
type Context={sample:string;lang:Language;stage:ExampleStage};
function ExampleList({sample,lang,stage,variable,choose}:Context & {variable?:Variable;choose?:(code:string)=>void}) {
	const examples=useMemo(()=>documentExamples(sample,lang,stage),[sample,lang,stage]);
	const [query,setQuery]=useState("");
	const [hover,setHover]=useState<Example>();
	const {token}=theme.useToken();
	const groups=new Map<string,Example[]>();
	const search=query.trim().toLowerCase();
	for(const example of examples) {
		if(variable && example.variable!==variable) continue;
		if(!(example.title+" "+example.code).toLowerCase().includes(search)) continue;
		if(!groups.has(example.group)) groups.set(example.group,[]);
		groups.get(example.group)!.push(example);
	}
	const current=hover??groups.values().next().value?.[0];
	return <Flex vertical gap={8}>
		<Input allowClear prefix={<SearchOutlined/>} placeholder="搜索字段或示例" value={query}
			onChange={e=>{setQuery(e.target.value);setHover(undefined);}}/>
		<div key={query} style={{maxHeight:"min(36dvh,320px)",overflow:"auto"}}>
			{!groups.size && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的示例"/>}
			{Array.from(groups,([group,items])=><div key={group}>
				<Typography.Text type="secondary" style={{fontSize:12,display:"block",padding:"6px 8px"}}>{group}</Typography.Text>
				{items.map((item,i)=>choose?
					<Button key={i} block type="text" style={{justifyContent:"start",paddingInline:8,background:current===item?token.controlItemBgHover:undefined}}
						onMouseEnter={()=>setHover(item)} onFocus={()=>setHover(item)} onClick={()=>choose(item.code)}>
						<span style={{overflow:"hidden",textOverflow:"ellipsis"}}>{item.title}</span>
					</Button>:
					<div key={i} className="json-script-api" style={{borderColor:token.colorBorderSecondary}}>
						<Typography.Text>{item.title}</Typography.Text>
						<Typography.Paragraph copyable={{text:item.code,tooltips:["复制示例","已复制"]}}><code>{item.code}</code></Typography.Paragraph>
					</div>)}
			</div>)}
		</div>
		{choose && current && <pre style={{margin:0,background:token.colorFillAlter,borderRadius:6,padding:10,
			whiteSpace:"pre-wrap",overflowWrap:"anywhere",height:80,overflow:"auto"}}>{current.code}</pre>}
	</Flex>;
}

export function InsertExample({disabled,code,onInsert,...ctx}:Context & {disabled:boolean;code:string;onInsert:(code:string)=>void}) {
	const [open,setOpen]=useState(false);
	const [pending,setPending]=useState("");
	function choose(next:string) {
		setOpen(false);
		if(next===code) return;
		if(code.trim()) setPending(next);
		else onInsert(next);
	}
	return <>
		<Popover trigger="click" placement="bottomLeft" open={open && !disabled} onOpenChange={setOpen}
			destroyOnHidden content={<div style={{width:"min(370px,76vw)"}}>{open && <ExampleList {...ctx} choose={choose}/>}</div>}>
			<Button size="small" disabled={disabled}>插入示例 <DownOutlined/></Button>
		</Popover>
		<Modal focusTriggerAfterClose={false} open={!!pending} centered title="替换当前步骤的脚本？" okText="替换" cancelText="取消"
			onCancel={()=>setPending("")} onOk={()=>{onInsert(pending);setPending("");}}>
			<Typography.Paragraph>当前步骤已有内容，确认后将替换为以下示例。</Typography.Paragraph>
			<pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",maxHeight:"30vh",overflow:"auto"}}>{pending}</pre>
		</Modal>
	</>;
}

export default function PipelineVariables(ctx:Context) {
	const {sample,lang,stage}=ctx;
	const [active,setActive]=useState<Variable>();
	const names:Variable[]=sample.startsWith("{")?stage==="sort"?["key"]:["key","value"]:["item","index","length"];
	const prefix=lang==="php"?"$":"";
	return <Flex align="center" gap={4} wrap>
		<Typography.Text type="secondary">输入变量</Typography.Text>
		{names.map(name=><Button key={name} size="small" type="link" style={{paddingInline:4}}
			title={"查看 "+prefix+name+" 用法"} onClick={()=>setActive(name)}>{prefix+name}</Button>)}
		<Modal open={!!active} centered title={prefix+active+" · 变量用法"} footer={null} onCancel={()=>setActive(undefined)}>
			{active && <>
				<Typography.Paragraph>{descriptions[active]} · {languages[lang]} · {{filter:"过滤",sort:"排序",transform:"转换"}[stage]}示例</Typography.Paragraph>
				<ExampleList {...ctx} variable={active}/>
			</>}
		</Modal>
	</Flex>;
}
