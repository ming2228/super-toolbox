import {bindSelectionSearch} from "./selectionSearch.ts";
import {historyField,isolateHistory} from "@codemirror/commands";
import type {ScriptSlot} from "../../utils/jsonScriptHistory.ts";
import {scriptHints} from "./scriptHints.ts";
import {libraries} from "./useScriptLint.ts";
import {requestFields,renameAt,requestRename,scriptNavigation,type RenameTarget,type ScriptEdit} from "./scriptNavigation.ts";
import {App,Button,Dropdown,Input,Modal} from "antd";
import {setDiagnostics} from "@codemirror/lint";
import type {LintIssue} from "./lintTypes.ts";
import {type MouseEvent,useLayoutEffect, useMemo, useRef, useState} from "react";
import {completionStatus} from "@codemirror/autocomplete";
import {basicSetup, EditorView} from "codemirror";
import {Compartment, EditorSelection, EditorState, Prec, StateEffect, Transaction} from "@codemirror/state";
import {Decoration, keymap, rectangularSelection} from "@codemirror/view";
import {foldState,HighlightStyle, syntaxHighlighting, StreamLanguage, type StreamParser} from "@codemirror/language";
import {javascript} from "@codemirror/lang-javascript";
import {python} from "@codemirror/lang-python";
import {php} from "@codemirror/lang-php";
import {ruby} from "@codemirror/legacy-modes/mode/ruby";
import {lua} from "@codemirror/legacy-modes/mode/lua";
import {tags as t} from "@lezer/highlight";
import {oneDarkTheme} from "@codemirror/theme-one-dark";
import type {Language} from "./scriptEngine.ts";
import {scriptCompletion} from "./scriptCompletion.ts";

interface Props {
	language: Language;
	code: string;
	source: string;
	pipeline?: boolean;
	slot?: ScriptSlot;
	fields?: readonly {name:string}[];
	onChange: (code: string) => void;
	onRun: () => void;
	line?: number;
	jumpTo?:{line:number};
	issues?:LintIssue[];
	checking?:boolean;
	busy?:boolean;
	getWorker:()=>Worker;
	runDisabled:boolean;
	samples?:Record<string,unknown[]>;
}

// legacy-modes declares the original standalone StringStream with private fields.
// Its tokenizers use the same public stream API now provided by language.
function legacyMode(parser: typeof lua) {
	return StreamLanguage.define(parser as unknown as StreamParser<unknown>);
}

const modes = {
	javascript: javascript(),
	typescript: javascript({typescript: true}),
	python: python(),
	php: php({plain: true}),
	lua: legacyMode(lua),
	ruby: legacyMode(ruby)
};

export const scriptColors = syntaxHighlighting(HighlightStyle.define([
	{tag:[t.name, t.variableName, t.self], color:"#a8d8ff"},
	{tag:[t.propertyName, t.attributeName], color:"#80e1d4"},
	{tag:[t.keyword, t.modifier, t.controlKeyword], color:"#d9a6ff", fontWeight:"600"},
	{tag:[t.typeName, t.className, t.namespace], color:"#ffda91"},
	{tag:[t.function(t.variableName), t.function(t.propertyName), t.standard(t.name)], color:"#73b7ff"},
	{tag:[t.string, t.character, t.regexp], color:"#a8db91"},
	{tag:[t.number], color:"#ffb574"},
	{tag:[t.bool, t.atom], color:"#ff92ad"},
	{tag:t.null, color:"#d9a6ff"},
	{tag:[t.operator, t.escape], color:"#71d9ee"},
	{tag:t.comment, color:"#99a6ba", fontStyle:"italic"},
	{tag:t.invalid, textDecoration:"underline wavy #ff7875"}
]));

const errorLine = new Compartment();
export const scriptTheme = EditorView.theme({
	"&": {height: "100%", fontSize: "14px"},
	".cm-scroller": {overflow: "auto", fontFamily: "Consolas, monospace"},
	".cm-line.cm-script-error": {backgroundColor: "#ff4d4f33", boxShadow: "inset 3px 0 #ff7875"}
});

export default function ScriptCode(props: Props) {
	const {language, source, code, line, slot} = props;
	const container = useRef<HTMLDivElement>(null);
	const editor = useRef<EditorView | null>(null);
	const completion = useMemo(()=>scriptCompletion(language,source,props.fields,props.pipeline,
		(doc,query)=>requestFields(props.getWorker(),language,doc,query)),
		[language,source,props.fields,props.pipeline,props.getWorker]);
	const currentCompletion = useRef(completion);
	currentCompletion.current = completion;
	const latest = useRef(props);
	latest.current = props;
	const {message}=App.useApp();
	const formatter=useRef<Worker|null>(null);
	const [formatting,setFormatting]=useState(false);
	const menuPosition=useRef<number|null>(null);
	const [selected,setSelected]=useState(false);
	const [target,setTarget]=useState<RenameTarget>();
	const [name,setName]=useState("");
	const [renameError,setRenameError]=useState("");
	const renaming=useRef(false);
	function openRename(next:RenameTarget) {
		if(latest.current.busy) return;
		setTarget(next);
		setName(next.name);
		setRenameError("");
	}
	async function rename() {
		const view=editor.current;
		if(!view || !target || renaming.current || latest.current.busy) return;
		renaming.current=true;
		try {
			const inputs=props.fields?["data","raw","row","rawRow","index","column","columnType"]:
				props.pipeline?(source.trimStart().startsWith("{")?["key","value"]:["item","index","length"]):["data"];
			const edits=await requestRename(props.getWorker(),language,target.doc,{
				name:name.trim(),position:target.position,reserved:[...inputs,...libraries[language]]
			});
			if(view!==editor.current || latest.current.busy || activeTarget.current!==target) return;
			if(view.state.doc!==target.doc) throw Error("脚本已更改，请重新选择变量");
			if(edits.length) view.dispatch({changes:edits,userEvent:"input.rename"});
			setTarget(undefined);
		} catch(e) {setRenameError(e instanceof Error?e.message:String(e));}
		finally {renaming.current=false;}
	}
	const activeTarget=useRef(target);
	activeTarget.current=target;
	function preventDefault(event:MouseEvent<HTMLDivElement>) {
		if((event.button===1||event.button===2) && event.target instanceof Node && editor.current?.contentDOM.contains(event.target))
			event.preventDefault();
	}
	function format(view:EditorView,scope:"auto"|"selection"|"document"="auto") {
		if(formatter.current || latest.current.busy) return true;
		const {doc,selection}=view.state;
		const ranges=scope==="document"?[]:selection.ranges.filter(r=>!r.empty && doc.sliceString(r.from,r.to).trim()).map(({from,to})=>({from,to}));
		if(scope==="selection"&&!ranges.length || !doc.toString().trim()) return true;
		const worker=new Worker(new URL("./formatScript.worker.ts",import.meta.url),{type:"module"});
		formatter.current=worker;
		setFormatting(true);
		function finish(error?:string) {
			worker.terminate();
			clearTimeout(timeout);
			if(worker!==formatter.current) return;
			formatter.current=null;
			setFormatting(false);
			if(error) void message.error("格式化失败，"+error);
		}
		const timeout=setTimeout(()=>finish("请求超时"),15000);
		worker.onerror=e=>finish(e.message||"无法加载格式化工具");
		worker.onmessage=({data})=>{
			if(worker!==formatter.current) return;
			finish(data.error);
			if(data.error || view!==editor.current || view.state.doc!==doc || latest.current.busy) return;
			const edits:ScriptEdit[]=data.edits;
			if(edits.some(e=>doc.sliceString(e.from,e.to)!==e.insert)) {
				const changes=view.state.changes(edits);
				const next=ranges.length?EditorSelection.create(selection.ranges.map(r=>{
					if(r.empty) return EditorSelection.cursor(changes.mapPos(r.head));
					const from=changes.mapPos(r.from,-1),to=changes.mapPos(r.to,1);
					return r.anchor===r.from?EditorSelection.range(from,to):EditorSelection.range(to,from);
				}),selection.mainIndex):EditorSelection.cursor(Math.min(selection.main.head,changes.newLength));
				view.dispatch({changes,selection:next,userEvent:"input.format",annotations:isolateHistory.of("full")});
			}
			view.focus();
		};
		worker.postMessage({lang:latest.current.language,code:doc.toString(),ranges});
		return true;
	}

	useLayoutEffect(() => {
		const extensions = [
			basicSetup, rectangularSelection({eventFilter:event=>event.button===1}),
			scriptHints(()=>latest.current),
			scriptNavigation(language,latest.current.getWorker,openRename,text=>void message.warning(text)),
			oneDarkTheme, scriptColors, scriptTheme, modes[language], errorLine.of([]),
			EditorView.contentAttributes.of({"aria-label": "转换脚本"}),
			EditorState.languageData.of(() => [{autocomplete: currentCompletion.current}]),
			Prec.high(EditorView.domEventHandlers({keydown(event,view) {
				// Dismiss the completion menu without closing its parent dialog.
				if(event.key==="Escape" && completionStatus(view.state)) event.stopPropagation();
			}})),
			Prec.high(keymap.of([{key:"Mod-Alt-l",run:format},{key: "Mod-Enter", run() {
				latest.current.onRun();
				return true;
			}}])),
			EditorView.updateListener.of(update => {
				if (!update.docChanged) return;
				const next = update.state.doc.toString();
				if (next !== latest.current.code) latest.current.onChange(next);
			})
		];
		const saved=slot?.state;
		const state=saved && saved.doc.toString()===latest.current.code
			? saved.update({effects:StateEffect.reconfigure.of(extensions)}).state
			: EditorState.create({doc:latest.current.code,extensions});
		const view=editor.current;
		if(view) view.setState(state);
		const current=editor.current??=new EditorView({parent:container.current!,state});
		menuPosition.current=null;
		if(slot) {
			slot.state=undefined;
			if(view) current.focus();
			current.scrollDOM.scrollTop=slot.top??0;
			current.scrollDOM.scrollLeft=slot.left??0;
		}
		return () => {
			if(slot) {
				slot.top=current.scrollDOM.scrollTop;
				slot.left=current.scrollDOM.scrollLeft;
				// Drop completion, diagnostics and listeners that capture the old dialog.
				slot.state=current.state.update({
					effects:StateEffect.reconfigure.of([historyField,foldState,EditorState.allowMultipleSelections.of(true)]),
					annotations:isolateHistory.of("full")
				}).state;
			}
			formatter.current?.terminate();
			formatter.current=null;
			setFormatting(false);
			setTarget(undefined);
		};
	}, [language,slot]);

	useLayoutEffect(()=>bindSelectionSearch(container.current!),[]);
	useLayoutEffect(()=>()=>{
		editor.current?.destroy();
		editor.current=null;
	},[]);

	useLayoutEffect(() => {
		const view = editor.current!;
		if (view.state.doc.toString() !== code) {
			view.dispatch({
				changes: {from: 0, to: view.state.doc.length, insert: code},
				annotations: slot ? isolateHistory.of("full") : Transaction.addToHistory.of(false),
				userEvent:slot ? "input.script" : undefined
			});
			if(slot) view.focus();
		}
	}, [code,slot]);

	useLayoutEffect(() => {
		const view = editor.current!;
		const doc = view.state.doc;
		if (!line || !Number.isInteger(line) || line < 1 || line > doc.lines) {
			view.dispatch({effects: errorLine.reconfigure([])});
			return;
		}
		const pos = doc.line(line).from;
		const marker = Decoration.line({class: "cm-script-error"}).range(pos);
		view.dispatch({effects: [
			errorLine.reconfigure(EditorView.decorations.of(Decoration.set([marker]))),
			EditorView.scrollIntoView(pos, {y: "center"})
		]});
	}, [line, language, source]);


	useLayoutEffect(()=>{
		const view=editor.current;
		const n=props.jumpTo?.line;
		if(!view||!n||n<1||n>view.state.doc.lines) return;
		const {from,to}=view.state.doc.line(n);
		view.dispatch({selection:{anchor:from,head:to},effects:EditorView.scrollIntoView(from,{y:"center"})});
		view.focus();
	},[props.jumpTo]);

	const [position,setPosition]=useState(0);
	const issues=props.issues;
	useLayoutEffect(()=>{
		const view=editor.current!;
		const size=view.state.doc.length;
		const diagnostics=(issues??[]).map(issue=>({...issue,from:Math.min(size,Math.max(0,issue.from)),to:Math.min(size,Math.max(issue.from,issue.to,0))}));
		view.dispatch(setDiagnostics(view.state,diagnostics));
		setPosition(0);
	},[issues,language,code,slot]);
	const current=issues?.[position]??issues?.[0];
	function jump() {
		const view=editor.current!;
		if(!issues?.length || !current) return;
		const next=view.state.selection.main.from===current.from && view.state.selection.main.to===current.to?(position+1)%issues.length:position;
		const issue=issues[next];
		setPosition(next);
		view.dispatch({selection:{anchor:Math.min(view.state.doc.length,Math.max(0,issue.from)),head:Math.min(view.state.doc.length,Math.max(0,issue.to))},scrollIntoView:true});
		view.focus();
	}
	return <div style={{display:"flex",flexDirection:"column",height:"100%",minHeight:0}}>
		<Dropdown trigger={["contextMenu"]} disabled={props.busy} onOpenChange={open=>{
			const view=editor.current;
			if(open && view) setSelected(view.state.selection.ranges.some(r=>!r.empty && !!view.state.sliceDoc(r.from,r.to).trim()));
		}} menu={{items:[
			{key:"run",label:props.pipeline?"运行预览":"运行",disabled:props.runDisabled},
			{key:"selection",label:"格式化选中代码",disabled:formatting||!selected},
			{key:"document",label:"格式化代码",disabled:formatting||!code.trim()},
			{type:"divider"},
			{key:"rename",label:"重命名变量",extra:"F2",disabled:!code.trim()}
		],onClick:({key})=>{
			const view=editor.current;
			if(!view) return;
			view.focus();
			if(key==="run") props.onRun();
			else if(key==="rename") view.dispatch({effects:renameAt.of(menuPosition.current??view.state.selection.main.head)});
			else format(view,key==="selection"?"selection":"document");
		}}}>
			<div ref={container} onContextMenu={event=>{
				menuPosition.current=editor.current?.posAtCoords({x:event.clientX,y:event.clientY})??null;
			}} onMouseDown={preventDefault} onAuxClick={preventDefault} style={{flex:1,minHeight:0,overflow:"hidden"}}/>
		</Dropdown>
		<Modal open={!!target} title="重命名变量" width={380} okText="重命名" cancelText="取消"
			onCancel={()=>setTarget(undefined)} onOk={rename} okButtonProps={{disabled:!name.trim()||props.busy}}
			afterClose={()=>editor.current?.focus()} destroyOnHidden>
			<Input placeholder="新变量名" autoFocus value={name} onChange={e=>{setName(e.target.value);setRenameError("");}}
				onPressEnter={e=>{if(!e.nativeEvent.isComposing && name.trim()) void rename();}}/>
			{renameError && <div role="alert" style={{color:"#ff7875"}}>{renameError}</div>}
		</Modal>
		{!props.fields && <div className="script-lint-bar">
			{current && issues ? <button type="button" onClick={jump} title={current.message} style={{color:current.severity==="error"?"#ff928c":"#ffcf77"}}>
				{issues.filter(i=>i.severity==="error").length} 错误 · {issues.filter(i=>i.severity==="warning").length} 警告 · {position+1}/{issues.length}　{current.message}
			</button> : <span>{props.checking?"检查中…":code.trim()?"静态检查通过":""}</span>}
			<Button size="small" type="text" style={{color:"#a8d8ff"}} disabled={!code.trim()||props.busy} loading={formatting}
				title="格式化选区或全文（⌘⌥L / Ctrl+Alt+L）" onClick={()=>format(editor.current!)}>格式化</Button>
		</div>}
	</div>;
}
