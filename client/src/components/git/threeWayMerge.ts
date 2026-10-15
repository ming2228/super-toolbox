import {diffLines} from "diff";
import type {GitConflict, ConflictResolution} from "../../http/git.ts";
import {conflictBlocks} from "./conflictModel.ts";

export type Side = "ours" | "theirs";
export type Decision = "pending" | "accept" | "discard";
export type MergeRegion = {
	id: number; from: number; to: number; ours: string; theirs: string; base: string;
	oursFrom: number; oursTo: number; theirsFrom: number; theirsTo: number;
	decisions: Record<Side, Decision>; manual: boolean; baseKnown: boolean;
};
export type MergeModel = {content: string; regions: MergeRegion[]; eol: string; wholeFile: boolean; userEdited: boolean; deleted: Record<Side, boolean>};
const lf = (text: string | null | undefined) => (text ?? "").replace(/\r\n/g, "\n");

function minimalBlock(block: ReturnType<typeof conflictBlocks>[number]) {
	const ours = block.ours.match(/[^\n]*\n|[^\n]+$/g) ?? [], theirs = block.theirs.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	let base = block.base;
	while (ours.length && theirs.length && ours[0] === theirs[0]) {
		const common = ours.shift()!; theirs.shift();
		if (base?.startsWith(common)) base = base.slice(common.length);
	}
	while (ours.length && theirs.length && ours[ours.length - 1] === theirs[theirs.length - 1]) {
		const common = ours.pop()!; theirs.pop();
		if (base?.endsWith(common)) base = base.slice(0, -common.length);
	}
	return {...block, ours: ours.join(""), theirs: theirs.join(""), base};
}

/** Map offsets in the auto-merged projection back to an original side. */
function sourceMapper(source: string, target: string): (from: number, to: number) => [number, number] {
	let a = 0, b = 0;
	const chunks: {from: number; to: number; targetFrom: number; targetTo: number; same: boolean}[] = [];
	for (const part of diffLines(source, target, {timeout: 200}) ?? []) {
		if (!part.added && !part.removed) {
			chunks.push({from: a, to: a + part.value.length, targetFrom: b, targetTo: b + part.value.length, same: true});
			a += part.value.length; b += part.value.length;
		} else {
			let last = chunks[chunks.length - 1];
			if (!last || last.same) {last = {from: a, to: a, targetFrom: b, targetTo: b, same: false}; chunks.push(last);}
			if (part.removed) {a += part.value.length; last.to = a;}
			else {b += part.value.length; last.targetTo = b;}
		}
	}
	const map = (pos: number, end: boolean) => {
		const changed = chunks.find((c) => !c.same && (c.from === c.to ? pos === c.from : end ? pos > c.from && pos <= c.to : pos >= c.from && pos < c.to));
		if (changed) return end ? changed.targetTo : changed.targetFrom;
		const same = chunks.find((c) => c.same && pos >= c.from && pos <= c.to);
		return same ? same.targetFrom + pos - same.from : target.length;
	};
	return (from, to) => [map(from, false), map(to, true)];
}

export function createMergeModel(snapshot: GitConflict): MergeModel {
	const working = lf(snapshot.working);
	const blocks = conflictBlocks(working, snapshot.markerSize);
	const baseBlocks = conflictBlocks(lf(snapshot.baseMerge), snapshot.markerSize);
	const model: MergeModel = {content: "", regions: [], eol: snapshot.working?.includes("\r\n") ? "\r\n" : "\n", wholeFile: !blocks.length && (!snapshot.ours || !snapshot.theirs), userEdited: false, deleted: {ours: !snapshot.ours, theirs: !snapshot.theirs}};
	if (!blocks.length && !model.wholeFile) return {...model, content: working};
	const list = model.wholeFile ? [{start: 0, end: working.length, ours: lf(snapshot.ours?.text), theirs: lf(snapshot.theirs?.text), base: lf(snapshot.base?.text)}] : blocks;
	let cursor = 0, oursProjection = "", theirsProjection = "";
	const positions: [number, number, number, number][] = [];
	for (const [id, block] of list.entries()) {
		const common = working.slice(cursor, block.start);
		model.content += common; oursProjection += common; theirsProjection += common;
		// Git's merge style may trim shared context that diff3 retains. Verify the
		// same ordinal block; repeated code must never borrow another block's base.
		const candidate = baseBlocks.length === blocks.length ? baseBlocks[id] : undefined;
		const minimal = candidate ? minimalBlock(candidate) : undefined;
		const matching = candidate?.ours === block.ours && candidate?.theirs === block.theirs ? candidate
			: minimal?.ours === block.ours && minimal?.theirs === block.theirs ? minimal : undefined;
		const originalBase = block.base ?? matching?.base;
		const base = originalBase ?? "";
		const from = model.content.length;
		positions.push([oursProjection.length, oursProjection.length + block.ours.length, theirsProjection.length, theirsProjection.length + block.theirs.length]);
		oursProjection += block.ours; theirsProjection += block.theirs; model.content += base;
		model.regions.push({id, from, to: model.content.length, ours: block.ours, theirs: block.theirs, base, baseKnown: originalBase !== undefined, oursFrom: 0, oursTo: 0, theirsFrom: 0, theirsTo: 0, decisions: {ours: "pending", theirs: "pending"}, manual: false});
		cursor = block.end;
	}
	model.content += working.slice(cursor); oursProjection += working.slice(cursor); theirsProjection += working.slice(cursor);
	const mapOurs = sourceMapper(oursProjection, lf(snapshot.ours?.text)), mapTheirs = sourceMapper(theirsProjection, lf(snapshot.theirs?.text));
	for (const region of model.regions) {
		const [a, b, c, d] = positions[region.id];
		[region.oursFrom, region.oursTo] = mapOurs(a, b);
		[region.theirsFrom, region.theirsTo] = mapTheirs(c, d);
	}
	return model;
}

export function editResult(model: MergeModel, from: number, to: number, insert: string, userEdit = true): MergeModel {
	const delta = insert.length - (to - from);
	const anchor = (pos: number, end: boolean) => pos < from ? pos : pos > to ? pos + delta : from + (end ? insert.length : 0);
	return {...model, userEdited: userEdit || model.userEdited, content: model.content.slice(0, from) + insert + model.content.slice(to), regions: model.regions.map((region) => {
		if (region.to <= from && region.from !== region.to) return region;
		if (region.from >= to && region.from !== region.to) return {...region, from: region.from + delta, to: region.to + delta};
		return {...region, from: anchor(region.from, false), to: anchor(region.to, true)};
	})};
}

export function chooseSide(model: MergeModel, id: number, side: Side, choice: Decision): MergeModel {
	const region = model.regions.find((r) => r.id === id);
	if (!region) return model;
	const decisions = {...region.decisions, [side]: choice};
	const accepted = (["ours", "theirs"] as const).filter((s) => decisions[s] === "accept");
	const replacement = accepted.length === 2 && region.ours === region.theirs ? region.ours : accepted.length ? accepted.map((s) => region[s]).join("") : region.base;
	const next = editResult(model, region.from, region.to, replacement, false);
	if (model.wholeFile) next.userEdited = false;
	next.regions = next.regions.map((r) => r.id === id ? {...r, from: region.from, to: region.from + replacement.length, decisions, manual: false} : r);
	return next;
}

export function markResolved(model: MergeModel, id: number): MergeModel {
	return {...model, regions: model.regions.map((r) => r.id === id ? {...r, manual: true} : r)};
}
export const regionResolved = (r: MergeRegion) => r.manual || (r.decisions.ours !== "pending" && r.decisions.theirs !== "pending" && (r.baseKnown || r.decisions.ours === "accept" || r.decisions.theirs === "accept"));
export const unresolvedCount = (m: MergeModel) => m.regions.filter((r) => !regionResolved(r)).length;
export function resolution(model: MergeModel): Pick<ConflictResolution, "choice" | "content"> {
	const region = model.regions[0];
	if (model.wholeFile && region && !region.manual && !model.userEdited) {
		for (const side of ["ours", "theirs"] as const) {
			if (model.deleted[side] && region.decisions[side] === "accept" && region.decisions[side === "ours" ? "theirs" : "ours"] !== "accept") return {choice: side};
		}
	}
	return {choice: "manual", content: model.content.replace(/\n/g, model.eol)};
}
