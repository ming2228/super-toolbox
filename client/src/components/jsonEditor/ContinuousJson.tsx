import {useLayoutEffect, useRef, useState, type RefObject} from "react";
import {useVirtualizer, type Virtualizer} from "@tanstack/react-virtual";
import {minimalSetup, EditorView} from "codemirror";
import {Decoration, WidgetType} from "@codemirror/view";
import {json} from "@codemirror/lang-json";
import {oneDark} from "@codemirror/theme-one-dark";

type Props = {
	parts: number;
	array: boolean;
	load: (index: number) => Promise<string>;
	onEdit: (index: number, text: string) => void;
	focus?: {index: number; offset: number; length: number; seq: number};
};

const line = 22;
const theme = EditorView.theme({
	"&": {fontSize: "14px", background: "transparent"},
	"&.cm-focused": {outline: "none"},
	".cm-scroller": {overflow: "visible", fontFamily: "inherit", lineHeight: line + "px"},
	".cm-content": {padding: "0"},
	".cm-line": {padding: "0 8px"}
});

// Keep structural punctuation out of editable documents and undo history.
const comma = Decoration.widget({side: 1, widget: new class extends WidgetType {
	toDOM() {
		const span = document.createElement("span");
		span.className = "continuous-json-comma";
		span.textContent = ",";
		return span;
	}
}()});
const separator = EditorView.decorations.of(view => Decoration.set([comma.range(view.state.doc.length)]));

type BlockProps = {
	index: number;
	size: number;
	list: Virtualizer<HTMLDivElement, HTMLDivElement>;
	latest: RefObject<Props>;
	focus: Props["focus"];
	handled: RefObject<number | undefined>;
};

function Block({index, size, list, latest, focus, handled}: BlockProps) {
	const container = useRef<HTMLDivElement>(null);
	const [view, setView] = useState<EditorView>();
	const [error, setError] = useState("");
	const [retry, setRetry] = useState(0);
	useLayoutEffect(() => {
		let active = true;
		let editor: EditorView | undefined;
		const parent = container.current!;
		const measure = () => {
			if (active && parent.offsetHeight) list.resizeItem(index, parent.offsetHeight);
		};
		const observer = new ResizeObserver(measure);
		void latest.current.load(index).then(doc => {
			if (!active) return;
			editor = new EditorView({
				parent, doc,
				extensions: [
					minimalSetup, json(), oneDark, theme,
					index + 1 < latest.current.parts ? separator : [],
					EditorView.updateListener.of(update => {
						if (update.docChanged) latest.current.onEdit(index, update.state.doc.toString());
					})
				]
			});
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
			editor?.destroy();
		};
	}, [index, latest, list, retry]);

	useLayoutEffect(() => {
		if (!focus || handled.current === focus.seq) return;
		if (error) handled.current = focus.seq;
		if (!view) return;
		// Wait for the block to replace its placeholder and acquire its true height.
		const frame = requestAnimationFrame(() => {
			const anchor = Math.min(focus.offset, view.state.doc.length);
			const head = Math.min(anchor + focus.length, view.state.doc.length);
			handled.current = focus.seq;
			view.focus();
			view.dispatch({selection: {anchor, head}, effects: EditorView.scrollIntoView(anchor, {y: "center"})});
		});
		return () => cancelAnimationFrame(frame);
	}, [view, focus, handled, error]);

	return <div data-index={index} style={{height: view ? undefined : size}}>
		<div ref={container}/>
		{!view && <div style={{position: "sticky", top: 0, paddingLeft: 8}}>
			{error ? <>{error} <button onClick={() => {setError(""); setRetry(n => n + 1);}}>重试</button></> : "加载中…"}
		</div>}
	</div>;
}

export default function ContinuousJson(props: Props) {
	const {parts, array, focus} = props;
	const latest = useRef(props);
	useLayoutEffect(() => {latest.current = props;});
	const scroll = useRef<HTMLDivElement>(null);
	const handled = useRef<number>(undefined);
	// Chromium caps scrollable height at ~33M px. CodeMirror scales each very
	// large document to 7M px. Reserve room for the visible block and neighbours.
	const limit = Math.floor(6000000 / parts);
	const list = useVirtualizer<HTMLDivElement, HTMLDivElement>({
		count: parts, getScrollElement: () => scroll.current,
		estimateSize: () => Math.min(limit, 22000),
		paddingStart: line, paddingEnd: line, overscan: 1
	});
	// A late-loading neighbour can be partially visible above a centred match.
	list.shouldAdjustScrollPositionOnItemSizeChange = item => {
		const el = scroll.current!;
		return item.end <= el.scrollTop + el.clientHeight / 2;
	};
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
		if (target) scroll.current!.scrollTop = target.start;
	}, [focus?.seq, list, items]);

	const boundary = {height: line, paddingLeft: 8, userSelect: "none"} as const;
	return <div ref={scroll} className="continuous-json" onScroll={({currentTarget: el}) => {
		atEnd.current = el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
	}} style={{
		flex: 1, minWidth: 0, minHeight: 0, overflow: "auto", overflowAnchor: "none",
		background: "#282c34", color: "#abb2bf", font: "14px/22px Consolas, monospace"
	}}>
		<div style={{height: total, position: "relative"}}>
			<div className="continuous-json-boundary" style={boundary}>{array ? "[" : "{"}</div>
			{items.map(({index, start, size}) => <div key={index} style={{position: "absolute", top: start, width: "100%"}}>
				<Block index={index} size={size} list={list} latest={latest} handled={handled}
					focus={focus?.index === index ? focus : undefined}/>
			</div>)}
			<div className="continuous-json-boundary" style={{...boundary, position: "absolute", bottom: 0}}>{array ? "]" : "}"}</div>
		</div>
	</div>;
}
