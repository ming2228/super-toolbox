import type {BindingRequest} from "./scriptNavigation.ts";
import type {LintContext,LintIssue} from "./lintTypes.ts";

async function check(ctx:LintContext):Promise<LintIssue[]> {
	switch(ctx.lang) {
		case "javascript":case "typescript":return (await import("./lintJs.ts")).lintJs(ctx);
		case "php":case "python":return (await import("./lintPyPhp.ts")).lintPyPhp(ctx);
		case "lua":case "ruby":return (await import("./lintLuaRuby.ts")).lintLuaRuby(ctx);
	}
}

let previous=new Map<string,LintIssue[]>();
self.onmessage=async ({data}:{data:{id:number;contexts:LintContext[]}|BindingRequest})=>{
	if ("request" in data) {
		const {request,lang,code}=data;
		try {
			if(data.fields) {
				const {luaRubyFields}=await import("./lintLuaRuby.ts");
				self.postMessage({request,result:await luaRubyFields(lang,code,data.fields)});
				return;
			}
			const api=await import("./scriptBindings.ts");
			const result=data.rename?await api.renameBinding(lang,code,data.rename.position,data.rename.name,data.rename.reserved):await api.scriptBindings(lang,code);
			self.postMessage({request,result});
		} catch(error) { self.postMessage({request,error:error instanceof Error?error.message:String(error)}); }
		return;
	}
	const next=new Map<string,LintIssue[]>();
	try {
		const results=[];
		for(const context of data.contexts) {
			const key=JSON.stringify(context);
			const issues=previous.get(key)??(await check(context)).sort((a,b)=>Number(!!b.blocking)-Number(!!a.blocking)||Number(b.severity==="error")-Number(a.severity==="error")||a.from-b.from);
			next.set(key,issues);
			results.push(issues);
		}
		previous=next;
		self.postMessage({id:data.id,results});
	} catch(error) {
		self.postMessage({id:data.id,error:String(error)});
	}
};
