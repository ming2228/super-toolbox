import {EditorView} from "@codemirror/view";
import {getSearchQuery,openSearchPanel,SearchQuery,setSearchQuery} from "@codemirror/search";

// Never turn a Select All on a multi-MiB block into an input or a RegExp.
const maxSelection=65536;

export function queryForSelection(text:string,regexp:boolean) {
	if(!text || text.length>maxSelection) return "";
	const escaped=regexp ? text.replace(/[.*+?^\x24{}()|[\]\\]/g,"\\$&") : text.replaceAll("\\","\\\\");
	return escaped.replaceAll("\r","\\r").replaceAll("\n","\\n").replaceAll("\t","\\t");
}

function cmSelection(cm:EditorView) {
	const {from,to}=cm.state.selection.main;
	return to-from<=maxSelection ? cm.state.sliceDoc(from,to) : "";
}

// CodeMirror only renders a window of the selection. Read its state before
// focus moves. Tree/table contenteditable cells and raw views use DOM ranges.
export function editorSelection(root:HTMLElement) {
	const active=document.activeElement;
	if(active instanceof HTMLElement && root.contains(active)) {
		if(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)
			return active.value.slice(active.selectionStart??0,active.selectionEnd??0);
		const cm=EditorView.findFromDOM(active);
		if(cm && cm.hasFocus) return cmSelection(cm);
	}
	const sel=root.ownerDocument.getSelection();
	if(!sel || sel.isCollapsed || !root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return "";
	return sel.toString();
}

// The stock Mod-f binding drops the replacement and ignores selections longer
// than 100 characters. Preserve the panel options and focus after dispatch.
export function bindSelectionSearch(root:HTMLElement) {
	const keydown=(event:KeyboardEvent)=>{
		if(event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)
			|| !["f","h"].includes(event.key.toLowerCase()) || !(event.target instanceof HTMLElement)) return;
		const cm=EditorView.findFromDOM(event.target);
		if(cm) {
			event.preventDefault();
			event.stopPropagation();
			const old=getSearchQuery(cm.state);
			const selection=cm.hasFocus ? queryForSelection(cmSelection(cm),old.regexp) : "";
			openSearchPanel(cm);
			cm.dispatch({effects:setSearchQuery.of(selection ? new SearchQuery({...old,search:selection}) : old)});
			const field=cm.dom.querySelector<HTMLInputElement>(".cm-search [main-field]");
			field?.focus();
			field?.select();
			return;
		}
		// The structured editor recreates its own search box on Ctrl+F/H.
		const mode=event.target.closest<HTMLElement>(".jse-tree-mode,.jse-table-mode");
		if(!mode) return;
		const selected=editorSelection(mode);
		const search=selected || mode.querySelector<HTMLInputElement>(".jse-search-input")?.value;
		const replacement=mode.querySelector<HTMLInputElement>(".jse-replace-input")?.value;
		requestAnimationFrame(()=>{
			const fill=(selector:string,value:string|undefined)=>{
				const field=mode.querySelector<HTMLInputElement>(selector);
				if(!field || !value) return;
				field.value=value;
				field.dispatchEvent(new Event("input",{bubbles:true}));
			};
			fill(".jse-search-input",search);
			fill(".jse-replace-input",replacement);
			mode.querySelector<HTMLInputElement>(".jse-search-input")?.select();
		});
	};
	root.addEventListener("keydown",keydown,true);
	return ()=>root.removeEventListener("keydown",keydown,true);
}
