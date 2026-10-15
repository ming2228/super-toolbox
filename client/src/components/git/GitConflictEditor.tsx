import {useEffect, useRef, useState} from "react";
import {Alert, Button, Modal, Space, Spin, Tag, Typography, message} from "antd";
import {EditorView} from "@codemirror/view";
import gitApi, {type GitConflict, type GitBranchList, type ConflictResolution} from "../../http/git.ts";
import MergeCodePane, {type PaneRegion} from "./MergeCodePane.tsx";
import {createMergeModel, chooseSide, editResult, markResolved, regionResolved, unresolvedCount, resolution, type MergeModel, type Side} from "./threeWayMerge.ts";
import "./threeWayMerge.css";

export type ConflictDraft = {snapshot: GitConflict; content: string; choice: ConflictResolution["choice"]; model?: MergeModel};
type Pane = Side | "result";
const lf = (s: string | null | undefined) => (s ?? "").replace(/\r\n/g, "\n");
const lines = (s: string) => s ? s.split("\n").length - (s.endsWith("\n") ? 1 : 0) : 0;

function draftFor(snapshot: GitConflict): ConflictDraft {
	const editable = snapshot.working !== null && (snapshot.ours?.mode ?? snapshot.theirs?.mode) !== "120000";
	const model = editable ? createMergeModel(snapshot) : undefined;
	return {snapshot, content: model?.content ?? snapshot.working ?? "", choice: "manual", model};
}

export default function GitConflictEditor({repoId, filePath, worktree, drafts, onResolved, onBusy, theirsLabel = "合入分支"}: {
	repoId: string; filePath: string; worktree?: string; drafts: Map<string, ConflictDraft>;
	onResolved: (state: GitBranchList) => void; onBusy: (busy: boolean) => void;
	theirsLabel?: string;
}) {
	const [draft, setDraft] = useState<ConflictDraft | null>(null);
	const [loading, setLoading] = useState(false), [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const [expanded, setExpanded] = useState(false);
	const [reload, setReload] = useState(0), [activeRegion, setActiveRegion] = useState(0);
	const views = useRef<Partial<Record<Pane, EditorView>>>({});
	const ignoredScroll = useRef(new WeakMap<EditorView, number>());
	const key = `${repoId}\0${worktree ?? ""}\0${filePath}`;
	useEffect(() => {
		let alive = true;
		setError(""); setDraft(null); setActiveRegion(0);
		const cached = drafts.get(key);
		if (cached) {
			let next = cached;
			if (!next.model) {
				next = draftFor(cached.snapshot);
				if (cached.choice !== "manual" || cached.content !== (cached.snapshot.working ?? "")) {
					next = {...next, content: lf(cached.content), choice: cached.choice, model: next.model ? {...next.model, content: lf(cached.content), regions: [], wholeFile: false} : undefined};
				}
			}
			drafts.set(key, next); setDraft(next); setLoading(false); return;
		}
		setLoading(true);
		void gitApi.readConflict(repoId, filePath, worktree).then((res) => {
			if (!alive) return;
			if (res.code === 200 && res.result) {const next = draftFor(res.result); drafts.set(key, next); setDraft(next);}
			else setError(res.message || "读取冲突文件失败");
		}).finally(() => {if (alive) setLoading(false);});
		return () => {alive = false;};
	}, [repoId, filePath, worktree, drafts, key, reload]);

	const update = (next: ConflictDraft) => {drafts.set(key, next); setDraft(next);};
	const updateModel = (model: MergeModel) => {if (draft) update({...draft, model, content: model.content, choice: "manual"});};
	const model = draft?.model;
	const pending = model ? unresolvedCount(model) : 0;
	const save = async () => {
		if (!draft || saving || pending) return;
		setSaving(true); onBusy(true); setError("");
		try {
			const result = draft.choice === "manual" && model ? resolution(model) : {choice: draft.choice, content: draft.content};
			const res = await gitApi.resolveConflict(repoId, {path: filePath, version: draft.snapshot.version, ...result}, worktree);
			if (res.code === 200 && res.result) {drafts.delete(key); message.success("已保存并标记解决"); onResolved(res.result);}
			else setError(res.message || "保存失败");
		} finally {setSaving(false); onBusy(false);}
	};
	const pickWhole = (side: Side) => {
		if (!draft) return;
		const content = lf(draft.snapshot[side]?.text);
		update({...draft, content, choice: side, model: model ? {...model, content, regions: [], wholeFile: false} : undefined});
	};
	const range = (r: NonNullable<typeof model>["regions"][number], pane: Pane): [number, number] => pane === "result" ? [r.from, r.to] : pane === "ours" ? [r.oursFrom, r.oursTo] : [r.theirsFrom, r.theirsTo];
	const navigate = (direction: number) => {
		if (!model?.regions.length) return;
		const id = (activeRegion + direction + model.regions.length) % model.regions.length;
		setActiveRegion(id);
		for (const pane of ["ours", "result", "theirs"] as const) {
			const view = views.current[pane]; if (!view) continue;
			view.dispatch({effects: EditorView.scrollIntoView(Math.min(range(model.regions[id], pane)[0], view.state.doc.length), {y: "center"})});
		}
	};
	const syncScroll = (source: Pane, view: EditorView) => {
		const ignored = ignoredScroll.current.get(view);
		if (ignored !== undefined && Math.abs(ignored - view.scrollDOM.scrollTop) < 1) {ignoredScroll.current.delete(view); return;}
		const pos = view.scrollDOM.scrollTop;
		const bounds = (r: NonNullable<typeof model>["regions"][number], pane: Pane, editor: EditorView) => {
			const [a, b] = range(r, pane).map((n) => Math.min(n, editor.state.doc.length));
			const counts = [lines(r.ours), lines(r.theirs), lines(model?.content.slice(r.from, r.to) ?? "")];
			const count = pane === "ours" ? counts[0] : pane === "theirs" ? counts[1] : counts[2];
			const padding = (Math.max(...counts) - count) * 20;
			const first = editor.lineBlockAt(a), last = editor.lineBlockAt(b);
			return [first.top - (a === b ? padding : 0), a === b || editor.state.doc.lineAt(b).from === b ? last.top : last.bottom + padding];
		};
		for (const target of ["ours", "result", "theirs"] as const) {
			const other = views.current[target]; if (!other || target === source) continue;
			const points = [[0, 0], ...(model?.regions.flatMap((r) => {const a = bounds(r, source, view), b = bounds(r, target, other); return [[a[0], b[0]], [a[1], b[1]]];}) ?? []), [view.contentHeight, other.contentHeight]];
			let mapped = other.contentHeight;
			for (let i = 1; i < points.length; i++) {
				const [a, b] = points[i - 1], [c, d] = points[i];
				if (pos <= c) {mapped = b + (c === a ? 0 : (pos - a) / (c - a) * (d - b)); break;}
			}
			const top = Math.max(0, mapped);
			if (Math.abs(other.scrollDOM.scrollTop - top) > 1) {other.scrollDOM.scrollTop = top; ignoredScroll.current.set(other, other.scrollDOM.scrollTop);}
		}
	};
	const pane = (name: Pane, title: string) => {
		if (!draft) return null;
		const side = name === "result" ? null : draft.snapshot[name];
		const value = name === "result" ? draft.content : side?.text !== null && side ? lf(side.text) : side ? "此文件为二进制或超过 1MB，请使用整个版本。" : "此分支已删除文件。";
		const regions: PaneRegion[] = model?.regions.map((r) => {
			const [from, to] = range(r, name);
			const counts = {ours: lines(r.ours), theirs: lines(r.theirs), result: lines(model.content.slice(r.from, r.to))};
			return {id: r.id, from, to, resolved: regionResolved(r), decision: name === "result" ? undefined : r.decisions[name], padding: Math.max(...Object.values(counts)) - counts[name]};
		}) ?? [];
		return <section className={`merge-column merge-column-${name}`} aria-label={title}>
			<div className="merge-column-heading"><Typography.Text strong>{title}</Typography.Text>{name === "result" ? <Tag color="blue">可编辑</Tag> : <Button size="small" disabled={saving} onClick={() => pickWhole(name)}>全部并入</Button>}</div>
			<MergeCodePane key={`${key}-${reload}-${name}`} value={value} label={title} filePath={filePath} side={name} readOnly={name !== "result" || !model} disabled={saving} regions={regions}
				onReady={(view) => {if (view) views.current[name] = view; else delete views.current[name];}}
				onScroll={(view) => syncScroll(name, view)}
				onAction={(id, action) => {if (!model) return; setActiveRegion(id); updateModel(action === "resolved" ? markResolved(model, id) : chooseSide(model, id, name as Side, action));}}
				onEdits={(changes) => {if (!model) return; let next = model; for (const c of [...changes].reverse()) next = editResult(next, c.from, c.to, c.insert); updateModel(next);}}
			/>
		</section>;
	};
	return <div className={`git-three-way${expanded ? " is-expanded" : ""}`}>
		<div className="merge-toolbar">
			<Space><Typography.Text strong>三方合并 · {filePath}</Typography.Text>{draft && <Tag color={pending ? "warning" : "success"}>{pending ? `${pending} 处待处理` : "已处理"}</Tag>}</Space>
			<Space size={6}><Button size="small" onClick={() => setExpanded(!expanded)}>{expanded ? "还原布局" : "展开编辑器"}</Button><Button size="small" disabled={!model?.regions.length || saving} onClick={() => navigate(-1)}>上一处</Button><Button size="small" disabled={!model?.regions.length || saving} onClick={() => navigate(1)}>下一处</Button><Button size="small" disabled={saving} onClick={() => Modal.confirm({title: "重新加载此文件？", content: "会丢弃这个文件尚未保存的编辑，重新读取冲突现场。", onOk: () => {drafts.delete(key); setReload((n) => n + 1);}})}>重新加载</Button></Space>
		</div>
		{error && <Alert type="error" showIcon message={error} />}
		{draft && draft.choice !== "manual" && !draft.snapshot[draft.choice] && <Alert type="info" message="保存后将删除此文件。" />}
		{loading ? <Spin style={{margin: "auto"}} /> : draft && <div className="merge-three-columns">{pane("ours", "当前分支")}{pane("result", "合并结果")}{pane("theirs", theirsLabel)}</div>}
		<div className="merge-footer"><Typography.Text type="secondary">→ / ← 并入 · × 丢弃 · 编辑中间结果后点 ✓ 标记解决</Typography.Text><Button type="primary" loading={saving} disabled={!draft || pending > 0 || (draft.choice === "manual" && !model)} onClick={() => void save()}>保存并标记解决</Button></div>
	</div>;
}
