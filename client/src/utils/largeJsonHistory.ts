import {difference} from "./jsonTransfer.ts";

export const historyLimit=16*1024*1024;
export type PageChange={part:number;from:number;oldLength:number;newLength:number;before:string|Blob;after:string|Blob};

// Store the changed range, not the formatted page. Blob-backed strings are
// JSON encoded so even a draft with an unpaired surrogate round-trips.
export function pageChange(part:number,old:string,next:string):PageChange {
	const {from,to,text}=difference(old,next);
	const before=old.slice(from,to);
	return {part,from,oldLength:old.length,newLength:next.length,before,after:text};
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
	if(text.length!==(redo?oldLength:newLength) || !text.startsWith(expected,from))
		throw Error("分块内容或排版已变化，无法安全恢复这次编辑");
	const replacement=await unpack(redo?after:before);
	return text.slice(0,from)+replacement+text.slice(from+expected.length);
}
