import {useState} from "react";
import {Button, Flex, Modal, Typography, theme} from "antd";
import {databaseRowNumber} from "../databasePreview.ts";
import {variables, variableInfo, variableName, type Context, type Variable} from "./databaseVariables.ts";
import {languages} from "./scriptEngine.ts";

export default function ScriptVariables(ctx:Context & {page:number}) {
	const [active,setActive] = useState<Variable>();
	const {token} = theme.useToken();
	const field = ctx.fields[ctx.index];
	const info = active && variableInfo(ctx,active);
	return <>
		<Flex wrap align="center" gap={4} className="json-script-dependencies" style={{background:token.colorFillAlter}}>
			<Typography.Text type="secondary">输入变量</Typography.Text>
			{variables.map(key => {
				const name = variableName(key,ctx.language);
				return <Button key={key} size="small" type="link" title={"查看 "+name+" 用法"}
					onClick={() => setActive(key)}>{name}</Button>;
			})}
		</Flex>
		<Modal open={!!info} destroyOnHidden centered title={info && info.title+" · 变量用法"} width={660} footer={null}
			onCancel={() => setActive(undefined)} styles={{body:{maxHeight:"70dvh",overflow:"auto"}}}>
			{info && <>
				<Typography.Paragraph>{info.description}</Typography.Paragraph>
				<Flex wrap gap={8} align="center">
					<Typography.Text strong>{field.name}</Typography.Text>
					<Typography.Text code>{field.type.toUpperCase()}</Typography.Text>
					<Typography.Text type="secondary">{ctx.typed ? "自动映射" : "原始值"} · {languages[ctx.language]}</Typography.Text>
					<Typography.Text code>{info.type}</Typography.Text>
				</Flex>
				<Typography.Paragraph style={{marginBlock:"14px 6px"}} strong>
					实际值示例{info.offset !== undefined && " · 第 "+databaseRowNumber(ctx.page,info.offset)+" 行"}
				</Typography.Paragraph>
				{info.text ? <pre style={{background:token.colorFillAlter,padding:10,maxHeight:154,overflow:"auto",
					whiteSpace:"pre-wrap",overflowWrap:"anywhere",borderRadius:6}}>{info.text}</pre> :
					<Typography.Paragraph type="secondary">当前范围没有可用的完整样本</Typography.Paragraph>}
				{(active === "row" || active === "rawRow") && <details style={{marginBottom:12}}>
					<summary style={{cursor:"pointer",color:token.colorLink}}>可用字段（{ctx.fields.length}）</summary>
					<Flex gap={6} wrap style={{maxHeight:140, overflow:"auto"}}>
						{ctx.fields.map(f => <Typography.Text key={f.name} code>{f.name} · {f.type.toUpperCase()}</Typography.Text>)}
					</Flex>
					<Typography.Text type="secondary">重名列依次追加 #2、#3。二进制字段按空值传入。运行时自动读取完整长文本。</Typography.Text>
				</details>}
				<Typography.Paragraph strong>{ctx.mode === "filter" ? "过滤示例" : "转换示例"}</Typography.Paragraph>
				{info.examples.map(({title,code}) =>
					<div key={title} className="json-script-api" style={{borderColor:token.colorBorderSecondary}}>
						<Typography.Text type="secondary">{title}</Typography.Text>
						<Typography.Paragraph copyable={{text:code,tooltips:["复制示例","已复制"]}}><code>{code}</code></Typography.Paragraph>
					</div>)}
			</>}
		</Modal>
	</>;
}
