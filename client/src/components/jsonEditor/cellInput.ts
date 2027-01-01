import type {JSONEditorSelection} from "vanilla-jsoneditor-cn";
import type {JsonAutosave} from "../../utils/jsonAutosave.ts";

// EditableDiv commits on blur or Enter, but Escape can remove it without blur.
// Losing browser focus leaves it open so the user can switch tabs to copy text.
export function bindCellInput(root:HTMLElement, hold:JsonAutosave["holdCell"]) {
	let cell:HTMLElement | undefined;
	let release:(()=>void) | undefined;
	let typedToStart=false;
	const observer=new MutationObserver(()=>{
		if(cell && !root.contains(cell)) finish();
	});
	function finish() {
		observer.disconnect();
		cell=undefined;
		release?.();
		release=undefined;
	}
	function input(event:Event) {
		const target=event.target;
		if(!(target instanceof HTMLElement) || target===cell || !target.matches(".jse-editable-div")) return;
		if(event.type==="focusin" && !typedToStart) return;
		finish();
		cell=target;
		release=hold(()=>target.blur());
		observer.observe(root,{childList:true,subtree:true});
	}
	function leave(event:FocusEvent) {
		if(event.target===cell && document.hasFocus()) finish();
	}
	root.addEventListener("input",input,true);
	root.addEventListener("focusin",input,true);
	root.addEventListener("focusout",leave,true);
	return {
		select(selection?:JSONEditorSelection) {
			// Typing with a cell selected creates the editor with the first
			// character already set, without dispatching a DOM input event.
			typedToStart=!!selection && "initialValue" in selection && selection.initialValue!==undefined;
		},
		detach() {
			root.removeEventListener("input",input,true);
			root.removeEventListener("focusin",input,true);
			root.removeEventListener("focusout",leave,true);
			finish();
		}
	};
}
