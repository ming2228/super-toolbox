import {formatJsonTemplate} from "../../../../shared/httpClientLoopValues.ts";
import {useEffect, useRef} from "react";
import {Dropdown, message} from "antd";
import {Compartment, EditorState} from "@codemirror/state";
import {EditorView, basicSetup} from "codemirror";
import {json} from "@codemirror/lang-json";
import {oneDark} from "@codemirror/theme-one-dark";
import {autocompletion, type CompletionSource} from "@codemirror/autocomplete";
import {applyAtHint, applyVarHint, filterMockHints, filterVarNames, findOpenAt, findOpenTemplate} from "./varHint.ts";
import {formatJson} from "../../utils/jsonFile.ts";

function varCompletion(varNames: string[]): CompletionSource {
	return (context) => {
		const text = context.state.doc.toString();
		const open = findOpenTemplate(text, context.pos);
		if (!open || varNames.length === 0) return null;
		const names = filterVarNames(varNames, open.prefix);
		if (names.length === 0) return null;
		return {
			from: open.from + 2,
			to: context.pos,
			filter: false,
			options: names.map((name) => ({
				label: name,
				apply: (view) => {
					const cur = view.state.doc.toString();
					const next = applyVarHint(cur, view.state.selection.main.head, name);
					if (!next) return;
					view.dispatch({
						changes: {from: 0, to: cur.length, insert: next.text},
						selection: {anchor: next.cursor}
					});
				}
			}))
		};
	};
}

function mockCompletion(): CompletionSource {
	return (context) => {
		const text = context.state.doc.toString();
		const open = findOpenAt(text, context.pos);
		if (!open) return null;
		const names = filterMockHints(open.prefix);
		if (names.length === 0) return null;
		return {
			from: open.from,
			to: context.pos,
			filter: false,
			options: names.map((name) => ({
				label: `@${name}`,
				apply: (view) => {
					const cur = view.state.doc.toString();
					const next = applyAtHint(cur, view.state.selection.main.head, name);
					if (!next) return;
					view.dispatch({
						changes: {from: 0, to: cur.length, insert: next.text},
						selection: {anchor: next.cursor}
					});
				}
			}))
		};
	};
}

export function JsonBodyEditor({
	value,
	onChange,
	varNames,
	templateMode = false,
	disabled = false
}: {
	value: string;
	onChange: (text: string) => void;
	varNames: string[];
 templateMode?: boolean;
 disabled?: boolean;
}) {
	const parentRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<EditorView | null>(null);
	const hintComp = useRef(new Compartment()).current;
	const editableComp = useRef(new Compartment()).current;
	const onChangeRef = useRef(onChange);
	const lastEmittedRef = useRef(value);
	onChangeRef.current = onChange;

	useEffect(() => {
		if (!parentRef.current) return;
		const view = new EditorView({
			parent: parentRef.current,
			state: EditorState.create({
				doc: value,
				extensions: [
					basicSetup,
					editableComp.of([EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)]),
					oneDark,
					json(),
					hintComp.of(autocompletion({override: [varCompletion(varNames), mockCompletion()]})),
					EditorView.updateListener.of((update) => {
						if (!update.docChanged) return;
						const next = update.state.doc.toString();
						lastEmittedRef.current = next;
						onChangeRef.current(next);
					})
				]
			})
		});
		viewRef.current = view;
		return () => {
			view.destroy();
			viewRef.current = null;
		};
		// mount once
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		viewRef.current?.dispatch({effects: editableComp.reconfigure([EditorState.readOnly.of(disabled),EditorView.editable.of(!disabled)])});
	}, [disabled, editableComp]);

	useEffect(() => {
		viewRef.current?.dispatch({
			effects: hintComp.reconfigure(autocompletion({override: [varCompletion(varNames), mockCompletion()]}))
		});
	}, [varNames, hintComp]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view || value === lastEmittedRef.current) return;
		if (view.state.doc.toString() === value) return;
		lastEmittedRef.current = value;
		view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: value}});
	}, [value]);

	const formatBody = () => {
		if (disabled) return;
		const view = viewRef.current;
		if (!view) return;
		const cur = view.state.doc.toString();
		try {
			const next = templateMode ? formatJsonTemplate(cur, 2) : formatJson(cur, 2);
			if (next === cur) return;
			view.dispatch({
				changes: {from: 0, to: cur.length, insert: next},
				selection: {anchor: next.length}
			});
		} catch (e) {
			message.error(e instanceof Error ? e.message : "格式化失败");
		}
	};

	return (
		<Dropdown
			trigger={["contextMenu"]}
			menu={{
				items: [{key: "format", label: "格式化 JSON"}],
				onClick: ({key}) => {
					if (key === "format") formatBody();
				}
			}}
		>
			<div ref={parentRef} className="http-client-json-body" />
		</Dropdown>
	);
}
