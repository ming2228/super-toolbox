import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex} from "@noble/hashes/utils.js";
import {difference} from "./jsonTransfer.ts";

export const historyLimit=16*1024*1024;
export type PageChange={part:number;from:number;context:string;oldLength:number;newLength:number;before:string|Blob;after:string|Blob};

export class StalePageChange extends Error {
	constructor() { super("分块内容或排版已变化，无法安全恢复这次编辑"); }
}

// The changed range is checked literally. Hash the rest once for both
// directions, preserving lone UTF-16 surrogates and bounding temporary memory.
function pageContext(text:string,from:number,to:number) {
	const hash=sha256.create();
	const buffer=new Uint16Array(Math.min(32768,from+text.length-to));
	let used=0;
	for(let i=0;i<text.length;i++) {
		if(i===from) i=to;
		if(i===text.length) break;
		buffer[used++]=text.charCodeAt(i);
		if(used===buffer.length) {
			hash.update(new Uint8Array(buffer.buffer));
			used=0;
		}
	}
	return bytesToHex(hash.update(new Uint8Array(buffer.buffer,0,used*2)).digest());
}

// Store the changed range, not the formatted page. Blob-backed strings are
// JSON encoded so even a draft with an unpaired surrogate round-trips.
export function pageChange(part:number,old:string,next:string):PageChange {
	const {from,to,text}=difference(old,next);
	const before=old.slice(from,to);
	return {part,from,context:pageContext(old,from,to),oldLength:old.length,newLength:next.length,before,after:text};
}
export function packChanges(changes:PageChange[]) {
	let size=0;
	for(const {before,after} of changes) {
		size+=typeof before==="string" ? 2*before.length : before.size;
		size+=typeof after==="string" ? 2*after.length : after.size;
	}
	if(size>historyLimit) {
		for(const patch of changes) {
			patch.before=new Blob([JSON.stringify(patch.before)]);
			patch.after=new Blob([JSON.stringify(patch.after)]);
		}
	}
	return size;
}

async function unpack(value:string|Blob):Promise<string> {
	return typeof value==="string"?value:JSON.parse(await value.text());
}

export async function restorePage(text:string,change:PageChange,redo:boolean) {
	const {from,before,after,oldLength,newLength}=change;
	const expected=await unpack(redo?before:after);
	if(text.length!==(redo?oldLength:newLength) || !text.startsWith(expected,from) ||
		pageContext(text,from,from+expected.length)!==change.context)
		throw new StalePageChange();
	const replacement=await unpack(redo?after:before);
	return text.slice(0,from)+replacement+text.slice(from+expected.length);
}
