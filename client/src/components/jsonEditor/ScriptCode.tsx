import {useLayoutEffect, useRef} from "react";
import {basicSetup, EditorView} from "codemirror";
import {Compartment, EditorState, Prec, Transaction} from "@codemirror/state";
import {Decoration, keymap} from "@codemirror/view";
import {HighlightStyle, syntaxHighlighting, StreamLanguage, type StreamParser} from "@codemirror/language";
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
	fields?: readonly {name:string}[];
	onChange: (code: string) => void;
	onRun: () => void;
	line?: number;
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
	const {language, source, code, line} = props;
	const container = useRef<HTMLDivElement>(null);
	const editor = useRef<EditorView | null>(null);
	const latest = useRef(props);
	latest.current = props;

	useLayoutEffect(() => {
		const completion = scriptCompletion(language, source, props.fields);
		const view = new EditorView({
			parent: container.current!,
			doc: latest.current.code,
			extensions: [
				basicSetup, oneDarkTheme, scriptColors, scriptTheme, modes[language], errorLine.of([]),
				EditorView.contentAttributes.of({"aria-label": "转换脚本"}),
				EditorState.languageData.of(() => [{autocomplete: completion}]),
				Prec.high(keymap.of([{key: "Mod-Enter", run() {
					latest.current.onRun();
					return true;
				}}])),
				EditorView.updateListener.of(update => {
					if (!update.docChanged) return;
					const next = update.state.doc.toString();
					if (next !== latest.current.code) latest.current.onChange(next);
				})
			]
		});
		editor.current = view;
		return () => {
			view.destroy();
			editor.current = null;
		};
	}, [language, source, props.fields]);

	useLayoutEffect(() => {
		const view = editor.current!;
		if (view.state.doc.toString() !== code) {
			view.dispatch({
				changes: {from: 0, to: view.state.doc.length, insert: code},
				annotations: Transaction.addToHistory.of(false)
			});
		}
	}, [code]);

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

	return <div ref={container} style={{height: "100%", width: "100%", minHeight: 0, overflow: "hidden"}}/>;
}
