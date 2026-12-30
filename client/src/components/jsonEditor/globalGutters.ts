import {Mode} from "vanilla-jsoneditor-cn";

// The bundled editor has no starting-index option. Translate labels only;
// keep the editor's local JSON pointers, selections and undo records intact.
// Remember the unmodified label across offset changes and Svelte/CM recycling.
const labels = new WeakMap<Text,{local:string; shown:string}>();
function adjust(element:Element,offset:number,range=false) {
	const node = element.firstChild;
	if (!(node instanceof Text)) return;
	const last = labels.get(node);
	const local = last?.shown===node.data ? last.local : node.data;
	if (!/\d/.test(local)) return;
	const shown = range
		? local.replace(/\d+/g,n=>String(Number(n)+offset))
		: local.replace(/^\s*(\d+)/,(_,n)=>String(Number(n)+offset));
	labels.set(node,{local,shown});
	if (node.data!==shown) node.data=shown;
}

export function globalGutters(parent:HTMLElement,mode:Mode,offset:number) {
	const text = mode===Mode.text;
	const tree = mode===Mode.tree;
	const target = parent.querySelector(text ? ".cm-lineNumbers" : tree ? ".jse-tree-mode .jse-root" : ".jse-table-mode tbody");
	if (!target) return;

	function update() {
		if (!target) return;
		if (tree) {
			for (const item of target.querySelectorAll(".jse-index")) {
				const path = item.closest(".jse-json-node")?.getAttribute("data-path");
				if (path && /^%2F\d+$/i.test(path)) adjust(item,offset);
			}
			for (const item of target.querySelectorAll(":scope > .jse-items > .jse-collapsed-items :is(.jse-text,.jse-expand-items)")) {
				adjust(item,offset,true);
			}
		} else {
			for (const item of target.querySelectorAll(text ? ".cm-gutterElement" : "th.jse-table-cell-gutter")) {
				if (item instanceof HTMLElement && item.style.visibility!=="hidden") adjust(item,offset);
			}
		}
	}
	const observer = new MutationObserver(records=>{
		if (records.every(record=>record.type==="characterData" && record.target instanceof Text &&
			labels.get(record.target)?.shown===record.target.data)) return;
		update();
	});
	update();
	observer.observe(target,{subtree:true,childList:true,characterData:true});
	return ()=>observer.disconnect();
}
