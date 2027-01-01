import {formatJsonWhitespace} from "./jsonWhitespace.ts";
import {historyLimit,pageChange,packChanges,restorePage,StalePageChange,type PageChange} from "./largeJsonHistory.ts";
import {clearScriptSessions,forgetScriptSession} from "./jsonScriptHistory.ts";
import {message} from "antd";
import http from "../http/defaultInstance.ts";
import {apiUrl} from "../http/apiBase.ts";
import {getLocalPrefs,isLocalId,setLocalPrefs} from "./jsonLocal.ts";
import {difference} from "./jsonTransfer.ts";
import {EditorWrites} from "./editorWrites.ts";

export type JsonPreferences = Record<string,unknown>;
type Step = {document?:{before:Blob;after:Blob};pages?:PageChange[]; part:number; from:number; before:string; after:string; size:number};
type Undo = {steps:Step[]; position:number; version?:string};
const histories = new Map<string,Undo>();
const values = new Map<string,JsonPreferences>();
const writes = new EditorWrites();
const endpoint = (id:string) => apiUrl("/jsonEditor/files/"+encodeURIComponent(id)+"/preferences");
const notify = (id:string) => window.dispatchEvent(new CustomEvent("json-prefs",{detail:id}));

export const waitPrefs = (id:string) => writes.run(id,async()=>{});
export async function loadPrefs(id:string) {
	await waitPrefs(id);
	if (isLocalId(id)) values.set(id,preferencesOnly(getLocalPrefs(id) ?? {}));
	else {
		const res = await http.get<{prefs:JsonPreferences}>(endpoint(id));
		if (!res.success) throw Error(res.message || "加载偏好失败");
		values.set(id,preferencesOnly(res.result?.prefs ?? {}));
	}
}
export function prefsFor(id:string):JsonPreferences { return values.get(id) ?? {}; }
// Legacy preference records can contain text diffs. Never copy them into a new record.
function preferencesOnly(source:JsonPreferences) {
	const prefs={...source};
	delete prefs.undo;
	return prefs;
}
export function cloudPrefs(id:string) {
	const prefs=preferencesOnly(prefsFor(id));
	delete prefs.skipOverwriteConfirm;
	return prefs;
}
export function forgetPrefs(id:string) { values.delete(id); histories.delete(id); forgetScriptSession(id); }
export function clearPrefs() { values.clear(); histories.clear(); clearScriptSessions(); }
export function savePrefs(id:string, patch:JsonPreferences) {
	const prefs = preferencesOnly({...prefsFor(id),...patch});
	values.set(id,prefs);
	notify(id);
	return writes.run(id,async ()=>{
		if (values.get(id)!==prefs) return;
		if (isLocalId(id)) return setLocalPrefs(id,prefs);
		const res = await http.put(endpoint(id),{prefs});
		if (!res.success) throw Error(res.message || "保存偏好失败");
	});
}
export function updatePrefs(id:string, patch:JsonPreferences) {
	void savePrefs(id,patch).catch(e=>message.warning(e.message));
}
export function historyFor(id:string):Undo {
	return histories.get(id) ?? {steps:[],position:0};
}
export function setHistory(id:string,history?:Undo) {
	if(history) histories.set(id,history);
	else histories.delete(id);
	notify(id);
}
// History is independent of document content. Keep a bounded chain of inverse edits.
export function recordEdit(id:string,part:number,old:string,text:string,version?:string,previous?:string) {
	if (old===text) return;
	const {from,to,text:after}=difference(old,text);
	const before=old.slice(from,to);
	appendStep(id,{part,from,before,after,size:new Blob([JSON.stringify([before,after])]).size},version,previous);
}

export function recordPages(id:string,pages:PageChange[],revision:number) {
	if(!pages.length) return;
	try {
		const size=packChanges(pages);
		appendStep(id,{pages,part:pages[0].part,from:0,before:"",after:"",size},String(revision),String(revision));
	} catch {
		setHistory(id);
		message.warning("无法记录本次编辑，已清除不再匹配的撤销历史，请先导出备份");
	}
}

// Only explicit formatting pays for rebasing undo offsets. Walk each touched
// page outward from the cursor, validating the original patch at every step.
// Keep incomplete intermediate drafts verbatim so both directions can cross them.
export async function reformatHistory(history:Undo,space:number,read:(part:number)=>Promise<string>):Promise<Undo> {
	const byPart=new Map<number,number[]>();
	const patches=history.steps.map((step,index)=>{
		for(const {part} of step.pages??[]) {
			const group=byPart.get(part)??[];
			group.push(index);
			byPart.set(part,group);
		}
		return new Map(step.pages?.map(change=>[change.part,change]));
	});
	function layout(text:string,historical=false) {
		try { JSON.parse(text); } catch { return text; }
		try { return formatJsonWhitespace(text,space); }
		catch(error) {
			// A retired draft can exceed the indentation budget even when the
			// current page fits. Keep its exact layout for undo and redo.
			if(historical && error instanceof RangeError) return text;
			throw error;
		}
	}
	let sliceStart=performance.now();
	for(const [part,indices] of byPart) {
		const current=await read(part);
		const formatted=layout(current);
		for(const redo of [false,true]) {
			let source=current,view=formatted;
			for(const index of redo?indices:indices.slice().reverse()) {
				if((index>=history.position)!==redo) continue;
				// A deep undo chain may touch the same large block repeatedly.
				if(performance.now()-sliceStart>16) {
					await new Promise(resolve=>setTimeout(resolve,0));
					sliceStart=performance.now();
				}
				const restored=await restorePage(source,patches[index].get(part)!,redo);
				const next=layout(restored,true);
				if(next===view) patches[index].delete(part);
				else patches[index].set(part,redo?pageChange(part,view,next):pageChange(part,next,view));
				source=restored;
				view=next;
			}
		}
	}
	const steps:Step[]=[];
	let position=0;
	for(const [index,step] of history.steps.entries()) {
		if(step.pages) {
			const pages=[...patches[index].values()];
			if(!pages.length) continue;
			steps.push({...step,part:pages[0].part,pages,size:packChanges(pages)});
		} else steps.push(step);
		if(index<history.position) position++;
	}
	// Whitespace can expand a formerly tiny patch. Retain the closest
	// reachable changes, including one oversized Blob-backed operation.
	let bytes=steps.reduce((sum,step)=>sum+step.size,0);
	while(bytes>historyLimit && steps.length>1) {
		if(position>steps.length-position) {
			bytes-=steps.shift()!.size;
			position--;
		} else bytes-=steps.pop()!.size;
	}
	return {...history,steps,position};
}

// Stage all pages before applying any. Drop only the unreachable side of
// the stack, and never invalidate a newer edit or a transient read failure.
export async function preparePageRestore(id:string,history:Undo,redo:boolean,parts:number,read:(part:number)=>Promise<string>) {
	const pages=new Map<number,string>();
	const step=history.steps[history.position-(redo?0:1)];
	try {
		for(const change of step.pages!) {
			if(change.part>=parts) throw new StalePageChange();
			pages.set(change.part,await restorePage(await read(change.part),change,redo));
		}
	} catch(error) {
		const live=historyFor(id);
		if(error instanceof StalePageChange && live.steps===history.steps && live.position===history.position) {
			const steps=redo ? live.steps.slice(0,live.position) : live.steps.slice(live.position);
			setHistory(id,{...live,steps,position:redo ? live.position : 0});
		}
		throw error;
	}
	return pages;
}

function appendStep(id:string,step:Step,version?:string,previous?:string) {
	const history=historyFor(id);
	const steps=history.version===previous ? history.steps.slice(0,history.position) : [];
	steps.push(step);
	let bytes=steps.reduce((n,x)=>n+x.size,0);
	// Allow a single oversized Blob-backed operation to remain reversible.
	const budget=step.pages ? historyLimit : 512*1024;
	while (steps.length>100 || (bytes>budget && steps.length>(step.pages?1:0))) bytes-=steps.shift()!.size;
	setHistory(id,{steps,position:steps.length,version});
}
export function replay(text:string,step:Step,redo:boolean) {
	const [expected,replacement]=redo?[step.before,step.after]:[step.after,step.before];
	if (step.from>text.length || !text.startsWith(expected,step.from)) throw Error("文件已变更，无法应用历史记录");
	return text.slice(0,step.from)+replacement+text.slice(step.from+expected.length);
}


// Reserve the map entry and allocate the checkpoint before publishing. Keep the
// previous undo stack visible until the revision-checked replacement succeeds.
export function prepareDocumentHistory(id:string,before:Blob,after:Blob):Undo {
	if(!histories.has(id)) histories.set(id,{position:0,steps:[]});
	return {position:1,version:undefined,steps:[{part:-2,from:0,before:"",after:"",size:0,document:{before,after}}]};
}
