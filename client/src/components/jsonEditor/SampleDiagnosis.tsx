import {Button,Flex,Typography} from "antd";
import type {SampleReport,SampleStage} from "../../utils/jsonSampleDiagnostics.ts";

const names={filter:"过滤",sort:"排序",transform:"转换"};
const labels={error:"执行错误",replay:"回退",handled:"AST 已处理",unsupported:"未加速"};
export type Location={stage:SampleStage;line:number};

export function SampleNotice({reports,open}:{reports:SampleReport[];open:()=>void}) {
	const summary=reports.filter(r=>r.replay).map(r=>names[r.stage]+" "+r.replay.toLocaleString()+" 条");
	if(!summary.length) return null;
	return <Flex wrap align="center" gap={4}>
		<Typography.Text type="warning">样本回退至原语言执行（{summary.join("、")}），全文处理可能变慢，请检查脚本。</Typography.Text>
		<Button type="link" size="small" onClick={open}>查看诊断</Button>
	</Flex>;
}

export function SampleDiagnosis({reports,jump}:{reports:SampleReport[];jump:(at:Location)=>void}) {
	return <>
		<strong>样本实际检测</strong>
		{reports.map(({stage,total,replay,unsupported,handled,error,reasons})=>{
			const hit=total-replay-unsupported-error;
			return <div key={stage}>
				<div>{names[stage]} · {total?
					"AST "+hit.toLocaleString()+" / "+total.toLocaleString()+" 条（"+(100*hit/total).toFixed(1)+"%）":"无样本"}
					{replay>0 && <Typography.Text type="warning"> · 回退 {replay.toLocaleString()} 条</Typography.Text>}
					{handled>0 && " · 已处理异常 "+handled.toLocaleString()+" 条"}
				</div>
				{reasons.map(({kind,reason,line,count},i)=>
					<div key={i}>
						{line && line>0 ? <Button type="link" size="small" style={{paddingInline:0,marginRight:6}}
							onClick={()=>jump({stage,line})}>第 {line} 行</Button>:null}
						<Typography.Text type={kind==="error"?"danger":kind==="replay"?"warning":"secondary"}>
							{reason} · {labels[kind]} {count.toLocaleString()} 条
						</Typography.Text>
					</div>)}
			</div>;
		})}
		<Typography.Text type="secondary">预览结果由原语言生成。各步骤独立检测同批输入，全文实际回退以应用后的统计为准。</Typography.Text>
	</>;
}
