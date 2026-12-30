import {useLayoutEffect, useRef, useState, type RefObject} from "react";
import {useVirtualizer, type Virtualizer} from "@tanstack/react-virtual";
import {expandAll,expandSelf,createJSONEditor, Mode, SelectionType, isTextContent, type Content, type JsonEditor, type JSONParser} from "vanilla-jsoneditor-cn";
import {message} from "antd";
import {exactJson} from "../../utils/exactJson.ts";
import type {Position} from "./useJsonNumbering.ts";
import {globalGutters} from "./globalGutters.ts";
import ContinuousTable from "./ContinuousTable.tsx";
import "./ContinuousJson.css";

type Props = {
	onReady?:()=>void;
	foldState?:{expanded:boolean};
	parts: number;
	locked: boolean;
	positions?: Position[];
	array: boolean;
	load: (index: number) => Promise<string>;
	onEdit: (index: number, page: string) => void;
	mode: Mode;
	onMode: (mode: Mode) => void;
	editors: Map<number,JsonEditor>;
	indent: number;
	initialPage: number;
	onVisible: (index: number) => void;
	focus?: {index: number; offset: number; length: number; seq: number};
};

const line = 20;
// Text blocks display members only. The parser sees a complete container,
// including when a native format/compact command round-trips the block.
function memberParser(array:boolean): JSONParser {
	return {
		parse: (text,reviver) => exactJson.parse(array ? "["+text+"]" : "{"+text+"}", reviver),
		stringify: (value,replacer,space) => {
			const text = exactJson.stringify(value,replacer,space);
			const inner = text?.slice(1,-1);
			return space ? inner?.replace(/^\n|\n$/g,"") : inner;
		}
	};
}

// Raw UTF-8 slices need not be valid JSON. Never send them to an editor
// that may repair, re-indent, or add delimiters to a fragment.
function RawText({text,focus,handled}:{text:string;focus:Props["focus"];handled:BlockProps["handled"]}) {
	const mark=useRef<HTMLElement>(null);
	useLayoutEffect(()=>{
		if (!focus || !mark.current || handled.current===focus.seq) return;
		const frame=requestAnimationFrame(()=>{
			handled.current=focus.seq;
			mark.current?.scrollIntoView({block:"center"});
		});
		return ()=>cancelAnimationFrame(frame);
	},[focus,handled]);
	return <div className="continuous-raw-text">{focus ? <>
		{text.slice(0,focus.offset)}<mark ref={mark}>{text.slice(focus.offset,focus.offset+focus.length)}</mark>
		{text.slice(focus.offset+focus.length)}
	</> : text}</div>;
}

type BlockProps = {
	foldState:Props["foldState"];
	index: number;
	offset: number;
	size: number;
	selected: boolean;
	activate: (index:number)=>void;
	list: Virtualizer<HTMLDivElement, HTMLDivElement>;
	latest: RefObject<Props>;
	focus: Props["focus"];
	handled: RefObject<number | undefined>;
};

function Block({foldState,index, offset, size, selected, activate, list, latest, focus, handled}: BlockProps) {
	const container = useRef<HTMLDivElement>(null);
	const [view, setView] = useState<JsonEditor>();
	const {mode,parts,editors,array,indent,positions} = latest.current;
	const raw = !positions;
	const [source,setSource] = useState<string>();
	const textMode = mode === Mode.text;
	const [error, setError] = useState("");
	const [retry, setRetry] = useState(0);
	useLayoutEffect(()=>{
		if(selected && (view || source!==undefined || error)) latest.current.onReady?.();
	},[selected,view,source,error,latest]);
	useLayoutEffect(() => {
		let active = true;
		let editor: JsonEditor | undefined;
		const parent = container.current!;
		const measure = () => {
			if (!active || !parent.offsetHeight) return;
			list.resizeItem(index, parent.parentElement!.offsetHeight);
		};
		const observer = new ResizeObserver(measure);
		void latest.current.load(index).then(doc => {
			if (!active) return;
			if (raw) {
				setSource(doc);
				observer.observe(parent);
				return;
			}
			const change = (mode:Mode)=>latest.current.onMode(mode);
			editor = createJSONEditor({
				target:parent,
				props:{
					content:textMode ? {text:doc} : {json:exactJson.parse(doc,null,true)}, mode, indentation:indent,
					maxDocumentSizeTextMode:Math.max(10*1024*1024,doc.length+1),
					onChangeMode:change,
					parser:textMode ? memberParser(array) : exactJson,
					mainMenuBar:true, navigationBar:false, statusBar:false, askToFormat:false,
					// Keep native commands that depend on a specific block or selection.
					onRenderMenu:(items:import("vanilla-jsoneditor-cn").MenuItem[])=>items.filter(item=>
						item.type==="button" && ["jse-expand-all","jse-collapse-all","jse-contextmenu"].includes(item.className ?? "")),
					onChange:(content:Content, previous:Content)=>{
						// Structural views can replace the root. A block must retain
						// its original envelope, or switching to text would strip data.
						const value = isTextContent(content) ? content.text : exactJson.stringify(content.json,null,indent) ?? "";
						if (!textMode && !value.trim().startsWith(array ? "[" : "{")) {
							editor?.set(previous);
							message.warning("请保留最外层"+(array ? "数组" : "对象"));
							return;
						}
						latest.current.onEdit(index,value);
					},
					onError:(e:Error)=>message.error(e.message)
				}
			});
			editors.set(index,editor);
			setView(editor);
			observer.observe(parent);
		}).catch(e => {
			if (active) {
				setError(String(e));
				list.resizeItem(index, line * 3);
			}
		});
		return () => {
			active = false;
			observer.disconnect();
			if (editor) {
				// TextMode buffers changes. Drain them before the virtual row is recycled.
				const focused = document.activeElement;
				if (!textMode && focused instanceof HTMLElement && parent.contains(focused)) focused.blur();
				editor.validate();
				editors.delete(index);
				void editor.destroy();
			}
		};
	}, [index, latest, list, retry, editors, mode, textMode, array, indent,raw]);

	useLayoutEffect(() => {
		if (!view) return;
		const parent = container.current!;
		const detach=globalGutters(parent,mode,offset);
		const numbers=parent.querySelector(".cm-lineNumbers");
		const content=parent.querySelector(".cm-content");
		const viewport=parent.closest<HTMLElement>(".continuous-json");
		if (!textMode || !numbers || !content || !viewport) return detach;
		// Measure both edges: CodeMirror adds a lint column before the
		// number and a fold column after it. Their widths vary with zoom.
		const measure=()=>{
			const origin=viewport.getBoundingClientRect().left-viewport.scrollLeft;
			const right=numbers.getBoundingClientRect().right-origin;
			const start=content.getBoundingClientRect().left-origin;
			if (right>0 && start>=right) {
				viewport.style.setProperty("--digits-right",right+"px");
				viewport.style.setProperty("--content-start",start+"px");
			}
		};
		const sizes=new ResizeObserver(measure);
		sizes.observe(numbers.parentElement!);
		sizes.observe(numbers);
		measure();
		return ()=>{sizes.disconnect();detach?.();};
	},[view,mode,offset,textMode]);

	// A new command also applies to rows mounted later by the virtualizer.
	// Keep the synthetic tree root open so block boundaries stay invisible.
	useLayoutEffect(()=>{
		if(!view || !foldState || mode===Mode.table) return;
		const frame=requestAnimationFrame(()=>{
			if(mode===Mode.tree) {
				if(!foldState.expanded) view.collapse([],true);
				view.expand([],foldState.expanded ? expandAll : expandSelf);
			} else {
				const selector=foldState.expanded?".jse-expand-all":".jse-collapse-all";
				container.current?.querySelector<HTMLButtonElement>(selector)?.click();
			}
		});
		return ()=>cancelAnimationFrame(frame);
	},[view,foldState,mode]);

	useLayoutEffect(() => {
		if (!focus || handled.current === focus.seq) return;
		if (error) handled.current = focus.seq;
		if (!view) return;
		// Wait for the block to replace its placeholder and acquire its true height.
		const frame = requestAnimationFrame(() => {
			const anchor = focus.offset;
			handled.current = focus.seq;
			view.focus();
			view.select({type:SelectionType.text,ranges:[{anchor,head:anchor+focus.length}],main:0});
		});
		return () => cancelAnimationFrame(frame);
	}, [view, focus, handled, error]);

	const loaded = view || source!==undefined;
	return <div data-index={index} data-active={selected} data-comma={!raw && textMode && index+1<parts}
		onFocusCapture={()=>activate(index)} onPointerDownCapture={()=>activate(index)} style={{height: loaded ? undefined : size}}>
		<div ref={container}>{source!==undefined && <RawText text={source} focus={focus} handled={handled}/>}</div>
		{!loaded && <div style={{position: "sticky", top: 0, paddingLeft: 8}}>
			{error ? <>{error} <button onClick={() => {setError(""); setRetry(n => n + 1);}}>重试</button></> : "加载中…"}
		</div>}
	</div>;
}

export default function ContinuousJson(props: Props) {
	const {parts, array, focus, positions} = props;
	const table = props.mode===Mode.table;
	const end = positions?.[parts];
	const delimiters = !!end && !table;
	const textMode = props.mode === Mode.text;
	const [active,setActive] = useState(props.initialPage);
	const latest = useRef(props);
	useLayoutEffect(() => {latest.current = props;});
	const scroll = useRef<HTMLDivElement>(null);
	const handled = useRef<number>(undefined);
	// Chromium caps scrollable height at ~33M px. CodeMirror scales each very
	// large document to 7M px. Reserve room for the visible block and neighbours.
	const limit = Math.max(1, Math.floor(6000000 / parts));
	const list = useVirtualizer<HTMLDivElement, HTMLDivElement>({
		count: parts, getScrollElement: () => scroll.current,
		estimateSize: () => Math.min(limit, 22000),
		paddingStart: delimiters ? line : 0, paddingEnd: delimiters ? line : 0, overscan: 1
	});
	// A late-loading neighbour can be partially visible above a centred match.
	list.shouldAdjustScrollPositionOnItemSizeChange = item => {
		const el = scroll.current!;
		return item.end <= el.scrollTop + el.clientHeight / 2;
	};
	const initialPage = useRef(props.initialPage);
	useLayoutEffect(() => {
		if (initialPage.current) list.scrollToIndex(initialPage.current, {align:"start"});
	}, [list]);
	const atEnd = useRef(false);
	const total = list.getTotalSize();
	useLayoutEffect(() => {
		if (atEnd.current) scroll.current!.scrollTop = total;
	}, [total]);
	const items = list.getVirtualItems();
	const previous = useRef<number[]>([]);
	useLayoutEffect(() => {
		const visible = items.map(item => item.index);
		for (const index of previous.current) {
			if (!visible.includes(index) && list.measurementsCache[index]?.size > limit) list.resizeItem(index, limit);
		}
		previous.current = visible;
	}, [items, limit, list]);
	useLayoutEffect(() => {
		if (!focus || focus.seq === handled.current) return;
		const target = list.measurementsCache[focus.index];
		atEnd.current = false;
		if (target) {
			scroll.current!.scrollTop = target.start;
			setActive(focus.index);
		}
	}, [focus?.seq, list, items]);

	const boundary = (number:number,delimiter:string) => <div className="continuous-json-boundary"
		style={{height:line,position:"absolute",bottom:number===1 ? undefined : 0}}>
		{textMode && <span>{number}</span>}<b>{delimiter}</b>
	</div>;
	return <div className="continuous-json-shell jse-theme-dark"
		style={{"--number-width":Math.max(4,String((end?.line ?? 0)+1).length)+"ch"} as React.CSSProperties}>
		{table && <ContinuousTable scroll={scroll}/>}
		<div ref={scroll} className="continuous-json" inert={props.locked}
		onScroll={({currentTarget: el}) => {
		const visible = list.getVirtualItemForOffset(el.scrollTop + (delimiters ? line : 0));
		if (visible) {
			latest.current.onVisible(visible.index);
			setActive(prev=>{
				const block = list.measurementsCache[prev];
				return block && block.start < el.scrollTop+el.clientHeight && block.end > el.scrollTop ? prev : visible.index;
			});
		}
		atEnd.current = el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
	}} style={{
		flex: 1, minWidth: 0, minHeight: 0, overflow: "auto", overflowAnchor: "none",
		color: "var(--jse-text-color)", font: "14px/22px Consolas, monospace"
	}}>
		<div style={{height: total, position: "relative"}}>
			{delimiters && boundary(1,array ? "[" : "{")}
			{items.map(({index, start, size}) => <div key={index} style={{position: "absolute", top: start, width: "100%"}}>
				<Block foldState={props.foldState} index={index} offset={!positions ? 0 : textMode ? positions[index].line : positions[index].member}
					selected={active===index} activate={setActive} size={size} list={list} latest={latest} handled={handled}
					focus={focus?.index === index ? focus : undefined}/>
			</div>)}
			{delimiters && boundary(end.line+1,array ? "]" : "}")}
		</div>
	</div></div>;
}
