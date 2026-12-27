import {lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useState} from "react";
import {App, Spin} from "antd";
import type {DatabaseRow} from "../../../shared/databaseManager.ts";
import type {LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import type {GridMemory} from "./databaseResultMemory.ts";
import {fieldsFor, needsRun, passingRows, refreshEvaluation, sameScriptRun, type Evaluated, type Mode, type ScriptRun} from "./databaseScripts.ts";

const ScriptDialog = lazy(() => import("./jsonEditor/ScriptDialog.tsx"));
const empty: never[] = [];

export function useDatabaseScripts<Row extends DatabaseRow>(
	data: readonly Row[] | undefined, columns: readonly {filterName?: string; mysqlType?: string}[], page: number,
	candidates:readonly Row[] | undefined, loadCellText:LoadDatabaseCellText, memory?:GridMemory
) {
	const {message} = App.useApp();
	const source = data ?? empty;
	const signature = JSON.stringify(fieldsFor(columns));
	const fields = useMemo(() => JSON.parse(signature) as ReturnType<typeof fieldsFor>, [signature]);
	const [state,setState] = useState(() => memory?.scripts ?? {signature,rules:[] as Evaluated[]});
	useLayoutEffect(() => {
		if (memory) memory.scripts = state;
	}, [memory, state]);
	const rules = state.signature === signature ? state.rules : empty;
	const [editing,setEditing] = useState<{index:number; mode:Mode}>();
	const [failed,setFailed] = useState<ScriptRun>();
	const scope = useMemo(() => passingRows(candidates ?? empty, rules),[candidates,rules]);
	const stale = rules.some(r => needsRun(r,source,scope));
	const error = !!failed && sameScriptRun(failed,source,rules,candidates ?? empty);
	useEffect(() => {
		// A narrower filter may already be covered. Allow retry when it is cleared again.
		if (failed && !error) setFailed(undefined);
	},[failed,error]);

	useEffect(() => {
		if (state.signature !== signature) {
			setEditing(undefined);
			setState({signature,rules:[]});
		}
	},[signature,state.signature]);

	// Never reuse another page's indexes, or re-evaluate a random/time-dependent
	// script between preview and Apply. Only refresh changes the source rows.
	useEffect(() => {
		if (!stale || !data || error) return;
		const controller = new AbortController();
		async function refresh() {
			const next: Evaluated[] = [];
			for (const rule of rules.filter(r => r.mode === "filter")) {
				next.push(rule.source === source ? rule :
					{...rule,source,evaluation:await refreshEvaluation(source,fields,rule,controller.signal,loadCellText)});
			}
			const eligible = passingRows(candidates ?? empty,next);
			for (const rule of rules.filter(r => r.mode === "transform")) {
				next.push(needsRun(rule,source,eligible) ?
					{...rule,source,evaluation:await refreshEvaluation(source,fields,rule,controller.signal,loadCellText,eligible)} : rule);
			}
			if (!controller.signal.aborted) setState({signature,rules:next});
		}
		void refresh().catch(reason => {
			if (controller.signal.aborted) return;
			setFailed({source,rules,candidates:candidates ?? empty});
			message.error("脚本重新运行失败，请修改或清除脚本。" + String(reason));
		});
		return () => controller.abort();
	},[source,fields,signature,rules,stale,data,error,message,candidates,loadCellText]);

	const rows = useMemo(() => !rules.length ? candidates : stale ? empty :
		candidates?.filter(row => scope.has(row)), [rules,candidates,scope,stale]);
	const transforms = useMemo(() => new Map(rules.filter(r => r.mode === "transform").map(r => [r.index,r.evaluation.values])),[rules]);
	function replace(index:number, mode:Mode, next?:Evaluated) {
		const remaining = rules.filter(r => r.index !== index || r.mode !== mode);
		if (next) remaining.push(next);
		setState({signature,rules:remaining});
		setEditing(undefined);
	}
	const selected = editing && rules.find(r => r.index === editing.index && r.mode === editing.mode);
	const previewSource = useMemo(() => editing ? JSON.stringify(source.map(row => row.cells[editing.index])) : "",[source,editing]);
	return {
		fields,
		rules,
		rows,
		busy: !!data && stale && !error,
		value: useCallback((row:Row,index:number) => stale ? undefined : transforms.get(index)?.get(row),[stale,transforms]),
		transformed: useMemo(() => [...transforms.keys()],[transforms]),
		filtered: useMemo(() => rules.filter(r => r.mode === "filter").map(r => r.index),[rules]),
		open: (index:number,mode:Mode) => setEditing({index,mode}),
		clear: (index:number,mode:Mode) => replace(index,mode),
		dialog: editing && fields[editing.index] ? <Suspense fallback={<Spin fullscreen />}>
			<ScriptDialog key={[page,editing.index,editing.mode].join("-")} source={previewSource}
				onClose={() => setEditing(undefined)}
				database={{...editing, page, selected, fields, scope, rows:source, loadCellText, apply:rule => replace(editing.index,editing.mode,rule)}} />
		</Suspense> : null,
	};
}
