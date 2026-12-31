import type {FieldQuery} from "./scriptFields.ts";
import {Prec,StateEffect,StateField,type Text} from "@codemirror/state";
import {Decoration,EditorView,keymap,ViewPlugin} from "@codemirror/view";
import type {Language} from "./scriptEngine.ts";
import type {Binding} from "./scriptBindings.ts";

type Rename={position:number;name:string;reserved:string[]};
export type BindingRequest={request:number;lang:Language;code:string;fields?:FieldQuery;rename?:Rename};
export type RenameTarget={doc:Text;name:string;position:number};
export type ScriptEdit={from:number;to:number;insert:string};
let serial=0;

function query<T>(worker:Worker,lang:Language,doc:Text,rename?:Rename,fields?:FieldQuery) {
	return new Promise<T>((resolve,reject)=>{
		const request=++serial;
		function receive({data}:MessageEvent) {
			if(data.request!==request) return;
			clean();
			if(data.error) reject(Error(data.error));
			else resolve(data.result);
		}
		function clean() {
			clearTimeout(timeout);
			worker.removeEventListener("message",receive);
		}
		const timeout=setTimeout(()=>{clean();reject(Error("分析超时，请重试"));},15000);
		worker.addEventListener("message",receive);
		worker.postMessage({request,lang,code:doc.toString(),rename,fields} satisfies BindingRequest);
	});
}

export function requestFields(worker:Worker,lang:Language,doc:Text,fields:FieldQuery) {
	return query<string[]>(worker,lang,doc,undefined,fields);
}

export function requestRename(worker:Worker,lang:Language,doc:Text,rename:Rename) {
	return query<ScriptEdit[]>(worker,lang,doc,rename);
}

export const renameAt=StateEffect.define<number>();
const resolved=StateEffect.define<Binding[]>();
const symbols=StateField.define<Binding[]>({
	create:()=>[],
	update(value,tr) {
		for(const effect of tr.effects) if(effect.is(resolved)) return effect.value;
		return tr.docChanged?[]:value;
	}
});
function at(bindings:Binding[],pos:number) {
	return bindings.find(b=>b.ranges.some(r=>r.from<=pos && pos<=r.to));
}
export function scriptNavigation(lang:Language,getWorker:()=>Worker,open:(target:RenameTarget)=>void,warn:(text:string)=>void) {
	let cached:{doc:Text;promise:Promise<Binding[]>}|undefined;
	let disposed=false;
	let timer:number|undefined;
	function load(view:EditorView) {
		const doc=view.state.doc;
		if(cached?.doc===doc) return cached.promise;
		const promise=query<Binding[]>(getWorker(),lang,doc).then(list=>{
			if(!disposed && view.state.doc===doc) view.dispatch({effects:resolved.of(list)});
			return list;
		});
		cached={doc,promise};
		return promise;
	}
	function schedule(view:EditorView) {
		clearTimeout(timer);
		cached=undefined;
		if(view.state.doc.length) timer=window.setTimeout(()=>void load(view).catch(()=>{}),250);
	}
	async function navigate(view:EditorView,pos:number,rename:boolean) {
		const doc=view.state.doc;
		try {
			const binding=at(await load(view),pos);
			if(disposed || view.state.doc!==doc) return;
			if(!binding) {
				if(rename) warn("请选择可重命名的局部变量");
				return;
			}
			if(rename) open({doc,position:pos,name:binding.name});
			else {
				view.dispatch({selection:{anchor:binding.definition},effects:EditorView.scrollIntoView(binding.definition,{y:"center"})});
				view.focus();
			}
		} catch(e) {if(!disposed) warn(String(e));}
	}
	return [
		symbols,
		EditorView.decorations.compute([symbols,"selection"],state=>{
			const sel=state.selection.main;
			const binding=at(state.field(symbols),sel.head);
			if(!binding || (!sel.empty && !binding.ranges.some(r=>r.from===sel.from && r.to===sel.to))) return Decoration.none;
			const mark=Decoration.mark({class:"cm-script-reference"});
			return Decoration.set(binding.ranges.filter(r=>r.from<r.to).map(r=>mark.range(r.from,r.to)),true);
		}),
		EditorView.updateListener.of(update=>{
			if(update.docChanged) schedule(update.view);
			for(const tr of update.transactions) for(const effect of tr.effects)
				if(effect.is(renameAt)) void navigate(update.view,effect.value,true);
		}),
		EditorView.domEventHandlers({
			mousedown(event,view) {
				if(event.button!==0 || !(event.metaKey||event.ctrlKey) || event.altKey || event.shiftKey) return false;
				const pos=view.posAtCoords({x:event.clientX,y:event.clientY});
				if(pos===null) return false;
				event.preventDefault();
				void navigate(view,pos,false);
				return true;
			}
		}),
		Prec.high(keymap.of([{key:"F2",run(view){void navigate(view,view.state.selection.main.head,true);return true;}}])),
		EditorView.theme({
			".cm-script-reference":{backgroundColor:"#4096ff42",borderBottom:"1px solid #69b1ff"},
			"&:has(.cm-script-reference) .cm-selectionMatch":{backgroundColor:"transparent"}
		}),
		ViewPlugin.define(view=>{schedule(view);return {destroy(){disposed=true;clearTimeout(timer);}};})
	];
}
