export type SearchOptions = {caseSensitive:boolean; regexp:boolean; wholeWord:boolean};
export const literal:SearchOptions={caseSensitive:true,regexp:false,wholeWord:false};
export type Span={offset:number;length:number};
export type SearchTask={
	text:string;query:string;options:SearchOptions;
	kind:"first"|"last"|"count"|"highlight"|"replace"|"boundary";
	prefix?:string;owned?:number;contentLength?:number;from?:number;end?:number;skipBefore?:number;
	match?:Span;replacement?:string;budget?:number;
};
export type SearchResult={count:number;spans:Span[];changed?:string;carry?:number;crossing?:Span};

// Upper bound in UTF-16 units for a flat expression. Keep unbounded repeats,
// backreferences and lookarounds on the existing per-segment worker path.
export function regexWidth(query:string):number|undefined {
	let width=0;
	for(let i=0;i<query.length;i++) {
		const c=query[i];
		if(c==="\\") {
			const escape=query[++i];
			if(!escape || /[1-9kpuP]/.test(escape)) return;
			width+=2;
		} else if(c==="[") {
			while(++i<query.length && query[i]!=="]") if(query[i]==="\\") i++;
			width+=2;
		} else if(c==="{") {
			if(query[i-1]===")") return;
			const end=query.indexOf("}",i);
			if(end===-1) return;
			const bounds=/^(\d+)(?:,(\d+))?$/.exec(query.slice(i+1,end));
			if(!bounds) return;
			width+=2*Number(bounds[2]??bounds[1]);
			i=end;
		} else if(c==="*" || c==="+" || (c==="(" && query[i+1]==="?")) return;
		else width+=2;
		if(width>65536) return;
	}
	return width;
}

export function pattern(query:string,options:SearchOptions) {
	const body=options.regexp ? query : query.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
	const word="[\\p{L}\\p{N}\\p{M}_]";
	return new RegExp(options.wholeWord ? "(?<!"+word+")(?:"+body+")(?!"+word+")" : body,
		options.caseSensitive ? "gmu" : "gimu");
}

// Never retain all hits in a file. Count without collecting ranges, highlight
// only a bounded set in a mounted block, and batch replacement output.
export function scanText(task:SearchTask):SearchResult {
	const {text,query,options,kind,match,replacement="",from=0,end=text.length,owned=text.length,contentLength=text.length}=task;
	const spans:Span[]=[];
	if (!query) return {count:0,spans};
	const re=pattern(query,options);
	const prefix=task.prefix??"";
	const input=prefix+text;
	re.lastIndex=prefix.length+from;
	const chunks:string[]=[],pieces:string[]=[];
	let selected=false;
	let count=0,cursor=0,remaining=task.budget??64*1024*1024;
	let carry=Math.max(0,from-owned);
	const stale="匹配内容已变化，请重新查找";
	const tooLarge="本次替换涉及的内容过大，请分批替换";
	for(let m;(m=re.exec(input));) {
		const offset=m.index-prefix.length,length=m[0].length;
		if(offset>=owned) break;
		if(kind==="boundary") {
			// Any start may become eligible when an earlier match carries over.
			// Probe overlapping starts too, on the same time-limited regex worker.
			if(offset+length>owned) return {count:1,spans};
			re.lastIndex=m.index+((input.codePointAt(m.index)??0)>65535?2:1);
			continue;
		}
		if(offset+length>end) {
			if(kind==="last" && offset<end && !spans.length) return {count,spans,crossing:{offset,length}};
			break;
		}
		if(!length) {
			// Advancing by a code point is required in Unicode mode.
			re.lastIndex+=(text.codePointAt(offset)??0)>65535?2:1;
			continue;
		}
		if(offset<(task.skipBefore??0)) continue;
		if(kind==="replace") {
			if(offset+length>contentLength) break;
			if(match && offset<match.offset) continue;
			if(match && (offset!==match.offset || length!==match.length)) throw Error(stale);
			selected=true;
			const value=options.regexp ? replacement.replace(/\$(\$|&|\d{1,2}|<[^>]+>)/g,(token,key:string)=>{
				if(key==="$") return "$";
				if(key==="&") return m[0];
				if(key.startsWith("<")) return m.groups ? m.groups[key.slice(1,-1)]??"" : token;
				if(+key>0 && +key<m.length) return m[+key]??"";
				if(key.length===2 && +key[0]>0 && +key[0]<m.length) return (m[+key[0]]??"")+key[1];
				return token;
			}) : replacement;
			if(value!==m[0]) {
				remaining-=offset-cursor+value.length;
				if(remaining<0) throw Error(tooLarge);
				pieces.push(text.slice(cursor,offset),value);
				if(pieces.length>=4096) {
					chunks.push(pieces.join(""));
					pieces.length=0;
				}
				cursor=offset+length;
				count++;
			}
			if(match) break;
			continue;
		}
		count++;
		if(kind==="count") {
			if(offset+length>owned) carry=offset+length-owned;
			continue;
		}
		if(kind==="last") spans[0]={offset,length};
		else spans.push({offset,length});
		if(kind==="first" || spans.length===10000) break;
	}
	if(match && !selected) throw Error(stale);
	if(kind==="count" && carry) return {count,spans,carry};
	if(kind!=="replace" || !count) return {count,spans};
	if(contentLength-cursor>remaining) throw Error(tooLarge);
	chunks.push(pieces.join(""),text.slice(cursor,contentLength));
	return {count,spans,changed:chunks.join("")};
}
