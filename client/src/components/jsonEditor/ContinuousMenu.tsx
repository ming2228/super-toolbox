import {useLayoutEffect,useRef,useState,type ReactNode} from "react";
import {createPortal} from "react-dom";
import {createJSONEditor,Mode,type JsonEditor,type OnRenderMenu} from "vanilla-jsoneditor-cn";

// The library only exposes its menu through an editor. Give it a constant
// empty document so the toolbar survives recycling every visible block.
export default function ContinuousMenu({mode,render,children}:{
	mode:Mode; render:OnRenderMenu; children:ReactNode;
}) {
	const host=useRef<HTMLDivElement>(null);
	const editor=useRef<JsonEditor|null>(null);
	const [menu,setMenu]=useState<HTMLElement|null>(null);
	const latest=useRef(render);
	latest.current=render;
	useLayoutEffect(()=>{
		const target=host.current!;
		const instance=createJSONEditor({target,props:{
			mode,content:{json:[]},mainMenuBar:true,navigationBar:false,statusBar:false,
			onRenderMenu:latest.current
		}});
		editor.current=instance;
		const attach=()=>{
			const node=target.querySelector<HTMLElement>(".jse-menu");
			if(node) {
				node.classList.add("continuous-toolbar");
				node.setAttribute("role","toolbar");
				node.setAttribute("aria-label","JSON 编辑工具");
			}
			setMenu(node);
		};
		attach();
		const observer=new MutationObserver(()=>{
			if(!target.querySelector(".continuous-toolbar")) attach();
		});
		observer.observe(target,{childList:true,subtree:true});
		return ()=>{
			observer.disconnect();
			editor.current=null;
			void instance.destroy();
		};
	},[mode]);
	useLayoutEffect(()=>{editor.current?.updateProps({onRenderMenu:render});},[render]);
	return <div className="continuous-menu-host jse-theme-dark" ref={host}>
		{menu && createPortal(children,menu)}
	</div>;
}
