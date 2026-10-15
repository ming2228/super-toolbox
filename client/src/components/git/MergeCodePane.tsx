import {useEffect, useRef} from "react";
import {Compartment, EditorState, RangeSet, type Extension} from "@codemirror/state";
import {EditorView, Decoration, GutterMarker, WidgetType, gutter} from "@codemirror/view";
import {basicSetup} from "codemirror";
import {oneDark} from "@codemirror/theme-one-dark";
import {highlightSource} from "./diffHighlightLoader.ts";
import "./diffHighlight.css";

export type PaneAction = "accept" | "discard" | "resolved";
export type PaneRegion = {id: number; from: number; to: number; resolved: boolean; decision?: string; padding: number};
type Props = {
	value: string; label: string; filePath: string; readOnly: boolean; side: "ours" | "result" | "theirs";
	regions: PaneRegion[]; disabled: boolean;
	onAction: (id: number, action: PaneAction) => void;
	onEdits?: (changes: {from: number; to: number; insert: string}[]) => void;
	onReady: (view: EditorView | null) => void;
	onScroll: (view: EditorView) => void;
};

class Spacer extends WidgetType {
	readonly height: number;
	constructor(height: number) {super(); this.height = height;}
	eq(other: Spacer) {return this.height === other.height;}
	toDOM() {const div = document.createElement("div"); div.className = "merge-line-spacer"; div.style.height = `${this.height}px`; return div;}
	get estimatedHeight() {return this.height;}
}

class Actions extends GutterMarker {
	readonly entries: PaneRegion[]; readonly side: Props["side"]; readonly disabled: boolean; readonly run: Props["onAction"];
	constructor(entries: PaneRegion[], side: Props["side"], disabled: boolean, run: Props["onAction"]) {super(); this.entries = entries; this.side = side; this.disabled = disabled; this.run = run;}
	toDOM() {
		const group = document.createElement("div"); group.className = "merge-block-actions";
		for (const entry of this.entries) {
			for (const action of (this.side === "result" ? ["resolved"] : ["accept", "discard"]) as PaneAction[]) {
				const button = document.createElement("button");
				const verb = action === "resolved" ? "将中间结果标记为已解决" : action === "accept" ? "并入" : "丢弃";
				const name = this.side === "ours" ? "当前分支" : this.side === "theirs" ? "合入分支" : "";
				button.title = button.ariaLabel = `冲突 ${entry.id + 1}：${verb}${name}`;
				button.textContent = action === "resolved" ? "✓" : action === "discard" ? "×" : this.side === "ours" ? "→" : "←";
				button.disabled = this.disabled || (action === "resolved" ? entry.resolved : entry.decision === action);
				button.className = `merge-block-action merge-action-${action}${button.disabled && !this.disabled ? " is-selected" : ""}`;
				button.addEventListener("mousedown", (event) => event.preventDefault());
				button.addEventListener("click", (event) => {event.preventDefault(); event.stopPropagation(); this.run(entry.id, action);});
				group.appendChild(button);
			}
		}
		return group;
	}
}

function decorations(view: EditorView, props: Props): Extension {
	const lines = new Map<number, boolean>();
	const actions = new Map<number, PaneRegion[]>();
	const widgets = [];
	for (const region of props.regions) {
		const from = Math.min(region.from, view.state.doc.length), to = Math.min(Math.max(from, region.to), view.state.doc.length);
		const first = view.state.doc.lineAt(from), last = view.state.doc.lineAt(Math.max(from, to - 1));
		actions.set(first.from, [...(actions.get(first.from) ?? []), region]);
		for (let n = first.number; n <= last.number; n++) {
			const pos = view.state.doc.line(n).from;
			lines.set(pos, (lines.get(pos) ?? true) && region.resolved);
		}
		if (region.padding > 0) widgets.push(Decoration.widget({widget: new Spacer(region.padding * 20), block: true, side: from === to ? -1 : 1}).range(from === to ? first.from : last.to));
	}
	const ranges = [...lines].map(([pos, resolved]) => Decoration.line({class: `merge-code-block ${resolved ? "is-resolved" : "is-pending"}`}).range(pos));
	return [
		EditorView.decorations.of(Decoration.set([...ranges, ...widgets], true)),
		gutter({class: "merge-actions-gutter", side: props.side === "ours" ? "after" : "before", markers: () => RangeSet.of([...actions].sort(([a], [b]) => a - b).map(([pos, entries]) => new Actions(entries, props.side, props.disabled, props.onAction).range(pos)))})
	];
}

export default function MergeCodePane(props: Props) {
	const host = useRef<HTMLDivElement>(null), viewRef = useRef<EditorView | null>(null);
	const latest = useRef(props); latest.current = props;
	const syncing = useRef(false);
	const marks = useRef(new Compartment()).current, editable = useRef(new Compartment()).current;
	const syntax = useRef(new Compartment()).current;
	useEffect(() => {
		if (!host.current) return;
		const view = new EditorView({parent: host.current, state: EditorState.create({doc: props.value, extensions: [
			basicSetup, oneDark,
			EditorView.contentAttributes.of({"aria-label": props.label}),
			EditorView.theme({"&": {height: "100%", fontSize: "13px"}, ".cm-scroller": {fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", overflow: "auto", lineHeight: "20px"}, ".cm-line": {padding: "0 8px"}}),
			marks.of([]), editable.of([]), syntax.of([]),
			EditorView.domEventHandlers({scroll: (_event, editor) => {latest.current.onScroll(editor);}}),
			EditorView.updateListener.of((update) => {
				if (!update.docChanged || syncing.current) return;
				const changes: {from: number; to: number; insert: string}[] = [];
				update.changes.iterChanges((from, to, _a, _b, insert) => changes.push({from, to, insert: insert.toString()}));
				latest.current.onEdits?.(changes);
			})
		]})});
		viewRef.current = view; latest.current.onReady(view);
		return () => {latest.current.onReady(null); view.destroy(); viewRef.current = null;};
		// Preserve the editor and its undo stack while the controlled document changes.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);
	useEffect(() => {
		const view = viewRef.current; if (!view) return;
		const old = view.state.doc.toString();
		if (old !== props.value) {
			let from = 0, a = old.length, b = props.value.length;
			while (from < a && from < b && old[from] === props.value[from]) from++;
			while (a > from && b > from && old[a - 1] === props.value[b - 1]) {a--; b--;}
			syncing.current = true;
			try {view.dispatch({changes: {from, to: a, insert: props.value.slice(from, b)}});} finally {syncing.current = false;}
		}
		view.dispatch({effects: [marks.reconfigure(decorations(view, props)), editable.reconfigure([EditorView.editable.of(!props.readOnly && !props.disabled), EditorState.readOnly.of(props.readOnly || props.disabled)])]});
		for (const container of view.dom.querySelectorAll(".cm-gutters")) {
			if (container.querySelector(".merge-actions-gutter")) container.removeAttribute("aria-hidden");
		}
	}, [props, marks, editable]);
	useEffect(() => {
		let alive = true;
		const timer = setTimeout(() => {void highlightSource(props.value, props.filePath).then((lines) => {
			const view = viewRef.current;
			if (!alive || !view || !lines || view.state.doc.toString() !== props.value) return;
			let offset = 0;
			const ranges = [];
			for (const line of lines) {
				for (const token of line) {if (token.className && token.text.length) ranges.push(Decoration.mark({class: token.className}).range(offset, offset + token.text.length)); offset += token.text.length;}
				offset++;
			}
			view.dispatch({effects: syntax.reconfigure(EditorView.decorations.of(Decoration.set(ranges, true)))});
		});}, 100);
		return () => {alive = false; clearTimeout(timer);};
	}, [props.value, props.filePath, syntax]);
	return <div className={`merge-code-pane merge-pane-${props.side}`} ref={host} />;
}
