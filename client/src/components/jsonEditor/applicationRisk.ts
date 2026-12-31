import type {SampleReport,SampleStage} from "../../utils/jsonSampleDiagnostics.ts";

const names={filter:"过滤",sort:"排序",transform:"转换"};
const stages=Object.keys(names) as SampleStage[];
type Check={reports?:SampleReport[];plans:string[];warnings:string[]|null};
export function applicationRisk(result:Check) {
	const details:string[]=[];
	const advice=new Set<string>();
	let target:{stage:SampleStage;line:number}|undefined;
	let slow=false;
	if(!result.reports || result.warnings===null) {
		details.push("无法确认 AST 加速情况。");
		advice.add("请重新运行预览，检查 AST 执行诊断。");
	}
	for(const [i,stage] of stages.entries()) {
		const report=result.reports?.find(r=>r.stage===stage);
		const plan=result.plans[i]??"";
		const limit=result.warnings?.find(w=>w.startsWith(names[stage]));
		if(limit || report?.unsupported || plan.includes(" · 原语言 · ")) {
			slow=true;
			details.push(plan || limit || names[stage]+"脚本无法使用 AST 加速。");
			target??={stage,line:Number(plan.match(/第 (\d+) 行/)?.[1]??1)};
			advice.add(limit?"建议将超限脚本按执行顺序拆分，分批处理。相互依赖的语句请放在同一批。":
				"请简化不支持的语句或函数调用，尽量将可独立执行的步骤分批处理。");
			continue;
		}
		if(!report?.replay) continue;
		const {total,replay,unsupported,error,reasons}=report;
		const hit=total-replay-unsupported-error;
		if(replay*2>=total) slow=true;
		details.push(names[stage]+"样本 "+total.toLocaleString()+" 条，回退 "+replay.toLocaleString()+" 条，AST 覆盖率 "+(100*hit/total).toFixed(1)+"%。");
		const causes=reasons.filter(r=>r.kind==="replay").sort((a,b)=>b.count-a.count);
		for(const cause of causes.slice(0,3)) {
			target??={stage,line:cause.line??1};
			details.push((cause.line?"第 "+cause.line+" 行 · ":"")+cause.reason+"（"+cause.count+" 条）");
			if(cause.reason.includes("JSON 解析"))
				advice.add("解析前先检查字段是否存在、是否为空及类型是否符合预期。只对需要解析的值调用 JSON 解析函数。");
			else advice.add("检查字段是否缺失或类型混用，为异常值设置符合业务要求的处理分支。");
		}
		if(causes.length>3) details.push("更多回退原因请查看 AST 执行诊断。");
	}
	return details.length?{details,advice:[...advice],target,slow}:undefined;
}
