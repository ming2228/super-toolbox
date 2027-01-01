import {useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject} from "react";
import {defaultRangeExtractor,useVirtualizer, type Virtualizer} from "@tanstack/react-virtual";
import {expandAll,expandSelf,createJSONEditor, Mode, isTextContent, type Content, type JsonEditor, type JSONParser} from "vanilla-jsoneditor-cn";
import {EditorView} from "@codemirror/view";
import {difference} from "../../utils/jsonTransfer.ts";
import {StateEffect,Transaction} from "@codemirror/state";
import {message} from "antd";
import {exactJson} from "../../utils/exactJson.ts";
import type {Position} from "./useJsonNumbering.ts";
import {globalGutters} from "./globalGutters.ts";
import ContinuousTable from "./ContinuousTable.tsx";
import {bindCellInput} from "./cellInput.ts";
import type {JsonAutosave} from "../../utils/jsonAutosave.ts";
import {installMarks,reveal,textView,type Highlight,type Hit} from "./continuousText.ts";
import "./ContinuousJson.css";

type Props = {
	highlights?: Highlight;
	cursorRef?:RefObject<(Hit & {index:number})|undefined>;
	onClearRoot?:()=>void;
	onReady?:()=>void;
	foldState?:{expanded:boolean};
	parts: number;
	locked: boolean;
	positions?: Position[];
	array: boolean;
	load: (index: number) => Promise<string>;
	onBuffered: () => void;
	onCell: JsonAutosave["holdCell"];
	onEdit: (index: number, page: string, previous:string) => void;
	patchers:Map<number,(text:string)=>void>;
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
function RawText({text,index,highlights,focus,handled}:{text:string} & Pick<BlockProps,"index"|"highlights"|"focus"|"handled">) {
	const mark=useRef<HTMLElement>(null);
	const [result,setResult]=useState<{search:Highlight;hits:Hit[]}>();
	useEffect(()=>{
		if(!highlights) {setResult(undefined);return;}
		const controller=new AbortController();
		const {signal}=controller;
		const timer=setTimeout(()=>{
			void highlights(index,text,signal).then(hits=>{
				if(!signal.aborted) setResult({search:highlights,hits});
			}).catch(()=>{/* Explicit navigation and count report search errors. */});
		},120);
		return ()=>{clearTimeout(timer);controller.abort();};
	},[highlights,index,text]);
	useLayoutEffect(()=>{
		if (!focus || !mark.current || handled.current===focus.seq) return;
		const frame=requestAnimationFrame(()=>{
			handled.current=focus.seq;
			mark.current?.scrollIntoView({block:"center"});
		});
		return ()=>cancelAnimationFrame(frame);
	},[focus,handled]);
	const hits=result && result.search===highlights ? result.hits : [];
	const nodes:ReactNode[]=[];
	let cursor=0;
	function append(hit:Hit,selected:boolean) {
		const end=Math.min(text.length,hit.offset+hit.length);
		if(hit.offset<cursor || hit.offset>=end) return;
		if(cursor<hit.offset) nodes.push(text.slice(cursor,hit.offset));
		const value=text.slice(hit.offset,end);
		nodes.push(selected ? <mark ref={mark} key={hit.offset}>{value}</mark> :
			<span className="json-global-hit" key={hit.offset}>{value}</span>);
		cursor=end;
	}
	for(const hit of hits) {
		if(focus && hit.offset>=focus.offset) break;
		append(hit,false);
	}
	// Always show the active hit, including one beyond the decoration cap.
	if(focus) {
		append(focus,true);
		for(const hit of hits) if(hit.offset>focus.offset) append(hit,false);
	}
	nodes.push(text.slice(cursor));
	return <div className="continuous-raw-text">{nodes}</div>;
}

type BlockProps = {
	highlights?:Highlight;
	foldState:Props["foldState"];
	index: number;
	offset: number;
	size: number;
	selected: boolean;
	enableOverscan?: (enabled:true)=>void;
	activate: (index:number)=>void;
	list: Virtualizer<HTMLDivElement, HTMLDivElement>;
	latest: RefObject<Props>;
	focus: Props["focus"];
	handled: RefObject<number | undefined>;
};

function Block({highlights,foldState,index, offset, size, selected, enableOverscan, activate, list, latest, focus, handled}: BlockProps) {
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
	// Give the first editor a paint before parsing and mounting hidden rows.
	// The virtualizer still requests every visible row, even without overscan.
	useEffect(()=>{
		if(!enableOverscan || !selected || !view) return;
		// A browser idle slot may be offered while the modal is closing.
		// Leave the first keystroke clear; scrolling and search bypass this delay.
		let idle:number|undefined;
		const timer=setTimeout(()=>{
			if(typeof requestIdleCallback==="function") {
				idle=requestIdleCallback(()=>enableOverscan(true),{timeout:500});
			} else enableOverscan(true);
		},350);
		return ()=>{
			clearTimeout(timer);
			if(idle!==undefined) cancelIdleCallback(idle);
		};
	},[selected,view,enableOverscan]);
	useLayoutEffect(() => {
		let active = true;
		let editor: JsonEditor | undefined;
		let cells: ReturnType<typeof bindCellInput> | undefined;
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
			let current=doc;
			if(!textMode) cells=bindCellInput(parent,latest.current.onCell);
			const change = (mode:Mode)=>latest.current.onMode(mode);
			editor = createJSONEditor({
				target:parent,
				props:{
					content:textMode ? {text:doc} : {json:exactJson.parse(doc,null,true)}, mode,
					// Compact output has no spacing, but CodeMirror requires a nonempty indent unit.
					indentation:textMode ? indent || 2 : indent,
					maxDocumentSizeTextMode:Math.max(10*1024*1024,doc.length+1),
					onChangeMode:change,
					onSelect:(selection:import("vanilla-jsoneditor-cn").JSONEditorSelection|undefined)=>{
						cells?.select(selection);
						const cursor=latest.current.cursorRef;
						if(!cursor || !selection || selection.type!=="text" || !parent.contains(document.activeElement)) return;
						const range=selection.ranges[selection.main];
						if(range) cursor.current={index,offset:Math.min(range.anchor,range.head),length:Math.abs(range.head-range.anchor)};
					},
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
						if(current===value) return;
						const old=current;
						current=value;
						latest.current.onEdit(index,value,old);
					},
					onError:(e:Error)=>message.error(e.message)
				}
			});
			editors.set(index,editor);
			latest.current.patchers.set(index,text=>{
				if(cm) {
					const {from,to,text:insert}=difference(cm.state.doc.toString(),text);
					current=text;
					cm.dispatch({changes:{from,to,insert},annotations:Transaction.addToHistory.of(false)});
					editor?.validate();
				} else {
					const content=textMode ? {text} : {json:exactJson.parse(text,null,true)};
					current=text;
					editor?.update(content);
				}
			});
			// The text editor debounces change events. Commit each deletion
			// before another command can merge it into the same undo step.
			const cm=textMode && textView(parent);
			if(cm) cm.dispatch({effects:StateEffect.appendConfig.of(EditorView.updateListener.of(update=>{
				if(!update.docChanged) return;
				if(update.transactions.some(t=>t.isUserEvent("input") || t.isUserEvent("delete") || t.isUserEvent("move")))
					latest.current.onBuffered();
				if(update.transactions.some(t=>t.isUserEvent("delete")))
					queueMicrotask(()=>{if(active) editor?.validate();});
			}))});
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
			cells?.detach();
			if (editor) {
				// TextMode buffers changes. Drain them before the virtual row is recycled.
				const focused = document.activeElement;
				if (!textMode && focused instanceof HTMLElement && parent.contains(focused)) focused.blur();
				editor.validate();
				latest.current.patchers.delete(index);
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
		let stop:(()=>void)|undefined;
		const frame=requestAnimationFrame(()=>{
			const cm=textView(container.current!);
			if(cm) stop=reveal(cm,focus,()=>{handled.current=focus.seq;});
		});
		return ()=>{cancelAnimationFrame(frame);stop?.();};
	}, [view, focus, handled, error]);

	useLayoutEffect(()=>{
		if(!view || !highlights || !textMode) return;
		const cm=textView(container.current!);
		if(cm) return installMarks(cm,index,highlights);
	},[view,index,textMode,highlights]);

	const loaded = view || source!==undefined;
	// A recycled row can return before ResizeObserver reports a change.
	// Its cached size may already have been capped to the offscreen estimate.
	useLayoutEffect(()=>{
		if(!loaded) return;
		const height=container.current?.parentElement?.offsetHeight;
		if(height && height!==size) list.resizeItem(index,height);
	},[loaded,size,index,list]);
	return <div data-index={index} data-active={selected} data-comma={!raw && textMode && index+1<parts}
		onFocusCapture={()=>activate(index)} onPointerDownCapture={()=>activate(index)} style={{height: loaded ? undefined : size}}>
			<div ref={container}>{source!==undefined && <RawText text={source} index={index} highlights={highlights} focus={focus} handled={handled}/>}</div>
		{!loaded && <div style={{position: "sticky", top: 0, paddingLeft: 8}}>
			{error ? <>{error} <button onClick={() => {setError(""); setRetry(n => n + 1);}}>重试</button></> : "加载中…"}
		</div>}
	</div>;
}

export default function ContinuousJson(props: Props) {
	const {parts, array, positions} = props;
	const table = props.mode===Mode.table;
	const [edge,setEdge]=useState<Props["focus"]>();
	const [collapsed,setCollapsed]=useState(!table && !!positions && props.foldState?.expanded===false);
	const focus=edge ?? props.focus;
	useLayoutEffect(()=>{setEdge(undefined);if(props.focus) setCollapsed(false);},[props.focus]);
	useLayoutEffect(()=>{if(!table && props.foldState) setCollapsed(!props.foldState.expanded);},[props.foldState,table]);
	useLayoutEffect(()=>{if(collapsed) props.onReady?.();},[collapsed,props.onReady]);
	const end = positions?.[parts];
	const delimiters = !!end && !table;
	const textMode = props.mode === Mode.text;
	const [active,setActive] = useState(props.initialPage);
	const [overscan,setOverscan]=useState(!textMode || !positions || parts<2 || props.initialPage!==0);
	const latest = useRef(props);
	useLayoutEffect(() => {latest.current = props;});
	const scroll = useRef<HTMLDivElement>(null);
	const handled = useRef<number>(undefined);
	// Chromium caps scrollable height at ~33M px. CodeMirror scales each very
	// large document to 7M px. Reserve room for the visible block and neighbours.
	const limit = Math.max(1, Math.floor(6000000 / parts));
	const list = useVirtualizer<HTMLDivElement, HTMLDivElement>({
		rangeExtractor:range=>{
			const indices=defaultRangeExtractor(range);
			// Keep a pending destination mounted while previous blocks shrink
			// and the real heights of the destination and neighbours arrive.
			if(!collapsed && focus && focus.seq!==handled.current && focus.index>=0 && focus.index<parts && !indices.includes(focus.index))
				indices.push(focus.index);
			return indices;
		},
		count: collapsed ? 0 : parts, getScrollElement: () => scroll.current,
		estimateSize: () => Math.min(limit, 22000),
		paddingStart: delimiters ? line : 0, paddingEnd: delimiters ? line : 0, overscan: overscan || focus ? 1 : 0
	});
	// A late-loading neighbour can be partially visible above a centred match.
	list.shouldAdjustScrollPositionOnItemSizeChange = item => {
		if(focus && handled.current!==focus.seq) return false;
		const el = scroll.current!;
		return item.end <= el.scrollTop;
	};
	const initialPage = useRef(props.initialPage);
	useLayoutEffect(() => {
		// scrollToIndex keeps correcting its target after measurement, which can
		// override a user scroll or a search immediately after reformatting.
		const item=list.measurementsCache[initialPage.current];
		if (initialPage.current && item && scroll.current) scroll.current.scrollTop=item.start;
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
		if (!focus || collapsed || focus.seq === handled.current) return;
		if(focus.index<0 || focus.index===parts) {
			const el=scroll.current!.querySelector<HTMLElement>(focus.index<0?".root-start b":".root-end b");
			el?.scrollIntoView({block:"center"});
			el?.focus({preventScroll:true});
			handled.current=focus.seq;
			return;
		}
		const target = list.measurementsCache[focus.index];
		atEnd.current = false;
		if (target && !props.editors.has(focus.index)) {
			scroll.current!.scrollTop = target.start;
			setActive(focus.index);
		}
	}, [focus?.seq, list, collapsed, parts]);

	const clicks=useRef(0);
	function editEdge(first:boolean) {
		if(!textMode) return;
		setCollapsed(false);
		setEdge({index:first?0:parts-1,offset:first?0:Number.MAX_SAFE_INTEGER,length:0,seq:--clicks.current});
	}
	const boundary = (number:number,delimiter:string) => {
		const first=number===1;
		const label=first?"编辑根节点开头":"编辑根节点末尾";
		const toggle=()=>setCollapsed(v=>!v);
		return <div className={"continuous-json-boundary "+(first?"root-start":"root-end")}
			style={{height:line,position:"absolute",bottom:first ? undefined : 0}}>
			{textMode && <span>{number}</span>}
			{first && <button type="button" className="root-fold" aria-expanded={!collapsed}
				title={collapsed?"展开根节点":"折叠根节点"} onClick={toggle}>{collapsed?"›":"⌄"}</button>}
			<b tabIndex={0} className={focus?.index===(first?-1:parts)?"root-match":""}
				title={textMode?label:undefined} onClick={()=>textMode?editEdge(first):toggle()}
				onKeyDown={event=>{
					if(event.key==="Enter" || event.key===(first?"ArrowDown":"ArrowUp")){
						event.preventDefault();editEdge(first);
					}
				}}>{delimiter}</b>
			{collapsed && <button type="button" className="root-summary" onClick={toggle}>… {end?.member.toLocaleString()} 项 {array?"]":"}"}</button>}
			{first && props.onClearRoot && <button type="button" className="root-clear" onClick={props.onClearRoot}>清空根节点</button>}
		</div>;
	};

	return <div className="continuous-json-shell jse-theme-dark"
		style={{"--number-width":Math.max(4,String((end?.line ?? 0)+1).length)+"ch"} as React.CSSProperties}>
		{table && <ContinuousTable scroll={scroll}/>}
		<div ref={scroll} className="continuous-json" inert={props.locked}
		onScroll={({currentTarget: el}) => {
		if(!overscan && el.scrollTop>0) setOverscan(true);
		const visible = list.getVirtualItemForOffset(el.scrollTop + (delimiters ? line : 0));
		if (visible && !collapsed) {
			latest.current.onVisible(visible.index);
			setActive(prev=>{
				const block = list.measurementsCache[prev];
				return block && block.start < el.scrollTop+el.clientHeight && block.end > el.scrollTop ? prev : visible.index;
			});
		}
		atEnd.current = (!focus || handled.current===focus.seq) && el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
	}} style={{
		flex: 1, minWidth: 0, minHeight: 0, overflow: "auto", overflowAnchor: "none",
		color: "var(--jse-text-color)", font: "14px/22px Consolas, monospace"
	}}>
		<div style={{height: total, position: "relative"}}>
			{delimiters && boundary(1,array ? "[" : "{")}
			{items.map(({index, start, size}) => <div key={index} style={{position: "absolute", top: start, width: "100%"}}>
				<Block highlights={props.highlights} foldState={props.foldState} index={index} offset={!positions ? 0 : textMode ? positions[index].line : positions[index].member}
					enableOverscan={overscan ? undefined : setOverscan}
					selected={active===index} activate={setActive} size={size} list={list} latest={latest} handled={handled}
					focus={focus?.index === index ? focus : undefined}/>
			</div>)}
			{delimiters && !collapsed && boundary(end.line+1,array ? "]" : "}")}
		</div>
	</div></div>;
}
