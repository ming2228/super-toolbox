import {formatJsonWhitespace} from "./jsonWhitespace.ts";
import {difference, type TextChange} from "./jsonTransfer.ts";

export type LocalChange = {snapshot?:string; patches:TextChange[]};

export function restorePart(source:string, change:LocalChange | null) {
	let text = change?.snapshot ?? source;
	for (const {from,to,text:insert} of change?.patches ?? []) {
		if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to > text.length)
			throw new Error("本地修改记录与分块不匹配，已暂停恢复");
		text = text.slice(0,from) + insert + text.slice(to);
	}
	return text;
}

export function updatePart(source:string, change:LocalChange | null, text:string, previous = restorePart(source,change)):LocalChange | null {
	if (source === text) return null;
	if (previous === text) return change;
	const patches = [...(change?.patches ?? []), difference(previous,text)];
	if (patches.length >= 100 || new Blob([JSON.stringify(patches)]).size > 256 * 1024)
		return {snapshot:text, patches:[]};
	return {...change, patches};
}

// Project an edit in a formatted view onto the corresponding source range.
// Offsets count UTF-16 code units. Whitespace inside strings remains significant.
export function preserveLayout(source:string, compact:string, next:string) {
	if(source===compact) return next;
	if(compact===next) return source;
	const change=difference(compact,next);
	let quoted=false, escaped=false, offset=0, start=-1, end=0;
	for(let i=0;i<source.length;i++){
		const c=source[i];
		if(!quoted && " \t\r\n".includes(c)) continue;
		if(offset===change.from) start=i;
		if(offset===change.to) {end=i;break;}
		if(escaped) escaped=false;
		else if(quoted && c==="\\") escaped=true;
		else if(c==='"') quoted=!quoted;
		offset++;
		end=i+1;
	}
	if(start<0) start=source.length;
	const result=source.slice(0,start)+change.text+source.slice(Math.max(start,end));
	// A changed string boundary can make old whitespace significant.
	return formatJsonWhitespace(result,0)===next ? result : next;
}
