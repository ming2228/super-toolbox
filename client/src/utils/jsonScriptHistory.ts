import type {EditorState} from "@codemirror/state";
import type {PipelineSpec} from "./jsonPipeline.ts";

export type ScriptSlot={state?:EditorState;top?:number;left?:number};
type Language=PipelineSpec["lang"];
type Stage="filter"|"sort"|"transform";
type Draft={spec:PipelineSpec;slots:Record<Stage,ScriptSlot>};
const documents=new Map<string,ScriptSession>();

// Sessions are memory-only. Saving a pipeline persists just its current spec.
class ScriptSession {
	private readonly drafts=new Map<Language,Draft>();
	current:Language;
	constructor(initial:PipelineSpec) {
		this.current=initial.lang;
		this.forLanguage(initial.lang).spec=initial;
	}
	forLanguage(lang:Language) {
		let draft=this.drafts.get(lang);
		if(!draft) {
			draft={spec:{lang,filter:"",sort:"",transform:"",desc:false},slots:{filter:{},sort:{},transform:{}}};
			this.drafts.set(lang,draft);
		}
		return draft;
	}
}

export function scriptSession(id:string,initial:PipelineSpec) {
	let session=documents.get(id);
	if(!session) {
		session=new ScriptSession(initial);
		documents.set(id,session);
	}
	return session;
}
export function forgetScriptSession(id:string){documents.delete(id);}
export function clearScriptSessions(){documents.clear();}
