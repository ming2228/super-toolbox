import type {Language} from "./scriptEngine.ts";

export type LintContext = {
	lang: Language;
	code: string;
	stage: "filter" | "sort" | "transform";
	reserved: string[];
	fields: string[];
	root: string;
};
export type LintIssue = {
	from: number;
	to: number;
	severity: "error" | "warning" | "info";
	message: string;
	blocking?: boolean;
};

function distance(a:string,b:string) {
	const row=Array.from({length:b.length+1},(_,i)=>i);
	for(let i=1;i<=a.length;i++) {
		let prev=i-1;
		row[0]=i;
		for(let j=1;j<=b.length;j++) {
			const old=row[j];
			row[j]=Math.min(old+1,row[j-1]+1,prev+Number(a[i-1]!==b[j-1]));
			prev=old;
		}
	}
	return row[b.length];
}

export function fieldIssue(ctx:LintContext,name:string,from:number,to:number):LintIssue|undefined {
	if(!ctx.fields.length||ctx.fields.includes(name)) return;
	let best="",limit=Math.min(2,Math.floor(name.length/2));
	if(name.length<=64) for(const key of ctx.fields.slice(0,128)) {
		if(Math.abs(key.length-name.length)>limit) continue;
		const d=distance(name,key);
		if(d<=limit) {best=key;limit=d-1;}
	}
	return {from,to,severity:"warning",message:"样本中未找到字段 "+name+(best?"，是否想用 "+best+"？":"")};
}
