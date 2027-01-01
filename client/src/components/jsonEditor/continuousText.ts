import {Compartment, StateEffect} from "@codemirror/state";
import {foldedRanges, unfoldEffect} from "@codemirror/language";
import {Decoration, EditorView} from "@codemirror/view";

export type Hit = {offset:number; length:number};
export type Highlight = (index:number,text:string,signal?:AbortSignal)=>Promise<Hit[]>;

export function textView(parent:HTMLElement) {
	const content=parent.querySelector<HTMLElement>(".cm-content");
	return content && EditorView.findFromDOM(content);
}

const slot=new Compartment();

// Attach once per mounted block. Decoration sets map cheaply to the visible
// lines and never mutate the DOM nodes maintained by the JSON editor.
export function installMarks(cm:EditorView,index:number,search:Highlight) {
	const block=cm.dom.closest<HTMLElement>("[data-comma]");
	const doc=cm.state.doc;
	let active=true;
	void search(index,doc.toString()).then(hits=>{
		if(!active || cm.state.doc!==doc || !hits.length) return;
		block?.classList.toggle("comma-hit",hits.some(hit=>hit.offset+hit.length>doc.length));
		const mark=Decoration.mark({class:"json-global-hit"});
		const marks=hits.flatMap(({offset,length})=>{
			const to=Math.min(doc.length,offset+length);
			return offset<to ? [mark.range(offset,to)] : [];
		});
		if(!marks.length) return;
		const set=Decoration.set(marks,true);
		const decorations=EditorView.decorations.compute(["doc"],state=>state.doc===doc ? set : Decoration.none);
		cm.dispatch({effects:slot.get(cm.state) ? slot.reconfigure(decorations) : StateEffect.appendConfig.of(slot.of(decorations))});
	}).catch(()=>{/* The search panel reports invalid patterns and timeouts. */});
	return ()=>{
		active=false;
		block?.classList.remove("comma-hit");
		if(slot.get(cm.state) && cm.dom.isConnected) cm.dispatch({effects:slot.reconfigure([])});
	};
}

export function reveal(cm:EditorView,hit:Hit,done:()=>void) {
	const viewport=cm.dom.closest<HTMLElement>(".continuous-json")!;
	const from=Math.min(hit.offset,cm.state.doc.length);
	const block=cm.dom.closest<HTMLElement>("[data-comma]");
	if(hit.length && hit.offset+hit.length>cm.state.doc.length) block?.classList.add("comma-selected");
	const to=Math.min(cm.state.doc.length,from+hit.length);
	const effects:StateEffect<unknown>[]=[];
	foldedRanges(cm.state).between(from,to,(a,b)=>{
		if(a<to && b>from) effects.push(unfoldEffect.of({from:a,to:b}));
	});

	cm.dispatch({selection:{anchor:from,head:to},effects});
	cm.focus();
	// A long wrapped line can move once the text replaces a CM gap. Measure
	// again after the virtual row and its neighbours finish resizing.
	let frame=0,tries=0,stable=0;
	function align() {
		const box=viewport.getBoundingClientRect();
		const coords=cm.coordsAtPos(from,1);
		const y=coords && coords.bottom>coords.top ? (coords.top+coords.bottom)/2 : cm.documentTop+cm.lineBlockAt(from).top;
		const delta=y-box.top-viewport.clientHeight/2;
		const old=viewport.scrollTop;
		if(Math.abs(delta)>1) viewport.scrollTop+=delta;
		stable=coords && coords.bottom>coords.top && old===viewport.scrollTop ? stable+1 : 0;
		if(++tries<30 && stable<6) frame=requestAnimationFrame(align);
		else done();
	}
	frame=requestAnimationFrame(align);
	return ()=>{cancelAnimationFrame(frame);block?.classList.remove("comma-selected");};
}
