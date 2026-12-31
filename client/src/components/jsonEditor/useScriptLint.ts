import {useCallback,useEffect,useRef,useState} from "react";
import type {LintContext,LintIssue} from "./lintTypes.ts";
import type {Language} from "./scriptEngine.ts";

const js=["JSON","dayjs","Decimal","decimal","BigInt"];
export const libraries:Record<Language,string[]>={
	javascript:js,typescript:js,python:["json","Decimal"],php:[],ruby:["JSON","BigDecimal"],
	lua:"os decimal math string table utf8 array null tryParseJson stringifyJson".split(" ")
};
type Stage=LintContext["stage"];
type Results=Partial<Record<Stage,LintIssue[]>>;

export function lintContexts(lang:Language,scripts:Partial<Record<Stage,string>>,fields:string[],object=false) {
	const inputs=object?["value","key"]:["item","index","length"];
	const contexts:LintContext[]=[];
	for(const stage of Object.keys(scripts) as Stage[]) {
		const code=scripts[stage];
		if(code?.trim()) contexts.push({lang,code,stage,root:inputs[0],reserved:[...inputs,...libraries[lang]],fields});
	}
	return contexts;
}

export function useScriptLint(contexts:LintContext[]) {
	const worker=useRef<Worker|null>(null);
	const getWorker=useCallback(()=>worker.current??=new Worker(new URL("./scriptLint.worker.ts",import.meta.url),{type:"module"}),[]);
	const sequence=useRef(0);
	const [state,setState]=useState<{contexts:LintContext[];issues:Results}>();
	useEffect(()=>()=>{worker.current?.terminate();worker.current=null;},[]);
	useEffect(()=>{
		if(!contexts.length) return;
		const id=++sequence.current;
		let timeout:number|undefined;
		function fail(message:string) {
			if(sequence.current!==id) return;
			worker.current?.terminate();
			worker.current=null;
			clearTimeout(timeout);
			setState({contexts,issues:{[contexts[0].stage]:[{from:0,to:1,severity:"error",blocking:true,message:"静态检查失败，请重试。"+message}]}});
		}
		const timer=setTimeout(()=>{
			try {
				const instance=getWorker();
				instance.onerror=e=>fail(e.message);
				instance.onmessage=({data})=>{
					if(data.id!==id || sequence.current!==id) return;
					clearTimeout(timeout);
					if(data.error) return fail(data.error);
					const issues:Results={};
					contexts.forEach(({stage},i)=>issues[stage]=data.results[i]);
					setState({contexts,issues});
				};
				instance.postMessage({id,contexts});
				timeout=window.setTimeout(()=>fail("检查超时"),15000);
			} catch(e) {fail(String(e));}
		},300);
		return ()=>{sequence.current++;clearTimeout(timer);clearTimeout(timeout);};
	},[contexts,getWorker]);
	const issues=state?.contexts===contexts?state.issues:{};
	const pending=!!contexts.length && state?.contexts!==contexts;
	const blocked=contexts.find(({stage})=>issues[stage]?.some(issue=>issue.blocking))?.stage;
	// A caught reference error can leave a valid preview but silently drop a write.
	const writeBlocked=contexts.find(({stage})=>issues[stage]?.some(issue=>issue.severity==="error"))?.stage;
	return {getWorker,issues,pending,blocked,writeBlocked,ready:!pending&&!blocked};
}
