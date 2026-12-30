import {useEffect, useMemo, useState} from "react";
import {loadMetrics} from "../../utils/largeJson.tsx";
import {measureMembers} from "../../utils/jsonMetrics.ts";
import type {LargeJsonDocument} from "../../utils/largeJsonDocument.ts";

type Counts = [members:number, formattedLines:number];
export type Position = {member:number; line:number};

// Counts describe a document revision. Editor whitespace can differ from its
// stored form until a reformat, even after the content was successfully saved.
export function useJsonNumbering(doc:LargeJsonDocument, enabled:boolean) {
	const [counts,setCounts] = useState<Counts[]>();
	const [overrides] = useState(()=>new Map<number,number>());
	const [error,setError] = useState("");
	const [attempt,setAttempt] = useState(0);
	useEffect(()=>{
		if (!enabled || counts) return;
		let current = true;
		setError("");
		const meta=doc.meta;
		void loadMetrics(doc.id,meta).then(data=>{
			if(current && doc.meta===meta) meta.metrics=data;
			if (current) setCounts(data);
		}).catch(e=>{
			if (current) setError(e instanceof Error ? e.message : "无法读取文件索引");
		});
		return ()=>{current=false;};
	},[enabled,doc,counts,attempt]);

	function update(pages:Iterable<[number,string]>) {
		if (!counts) return;
		const changes = new Map<number,Counts>();
		for (const [index,page] of pages) {
			const inner = doc.members(page);
			changes.set(index,measureMembers(inner));
			let lines=1;
			for (let i=inner.indexOf("\n");i!==-1;i=inner.indexOf("\n",i+1)) lines++;
			overrides.set(index,lines);
		}
		setCounts(prev=>{
			if (!prev) return prev;
			const next = prev.slice();
			for (const [index,metrics] of changes) next[index] = metrics;
			return next;
		});
	}

	function resetLayout() {
		overrides.clear();
		setCounts(prev=>prev?.slice());
	}

	const positions = useMemo(()=>{
		if (!counts) return;
		let member=0, line=1; // Outer opening delimiter is on line one.
		const offsets = counts.map(([members,formattedLines],index)=>{
			const start = {member,line};
			member+=members;
			line+=overrides.get(index) ?? (doc.space ? formattedLines : 1);
			return start;
		});
		offsets.push({member,line});
		return offsets;
	},[counts,overrides,doc.space]);
	return {positions,error,retry:()=>setAttempt(n=>n+1),update,resetLayout};
}
