import type {PageIndex} from "./jsonPages.ts";

export type OutputReader={
	memory:WebAssembly.Memory;
	input(n:number):number;
	line_batch(n:number):number;
	source_window(first:number):number;
	output(kind:number):number;
	run(op:number):number;
};

export type SortedSource={
	wasm?:OutputReader;
	native?:Uint32Array;
	publish?:(index:PageIndex)=>void;
};

// Same cuts as indexJson. Count members in destination order, then add line
// counts while visiting source bytes. Use first-pass counts when available.
export class OutputPages {
	private start=1;
	private rows=0;
	private end=0;
	private valid=true;
	private index:PageIndex & {metrics:[number,number][]};
	private measured=0;
	private uniform:number;
	private linePtr=0;
	private pair=0;
	private counts?:Uint8Array;
	private sum=0;
	private reader:OutputReader;
	constructor(reader:OutputReader,object:boolean,native:boolean) {
		this.reader=reader;
		this.uniform=native ? 0 : reader.output(26);
		this.linePtr=native ? 0 : reader.output(27);
		this.pair=native ? 0 : reader.output(28);
		this.index={array:!object,object,ranges:[],metrics:[]};
	}
	private cut() {
		this.index.ranges.push([this.start,this.end]);
		this.index.metrics.push([this.rows,this.rows*this.uniform+this.sum]);
		this.rows=0;
		this.sum=0;
		this.start=this.end+1;
	}
	add(n:number,id:number) {
		if(!this.valid) return;
		if(n>1<<20) {this.valid=false;return;}
		if(this.rows && this.end+1+n-this.start>1<<20) this.cut();
		if(this.linePtr) {
			// An index window may grow memory and detach the previous view.
			if(!this.counts?.byteLength) this.counts=new Uint8Array(this.reader.memory.buffer,this.linePtr,this.pair ? Math.ceil(this.reader.output(4)/8) : this.reader.output(4));
			if(this.pair) {
				const bit=(this.counts[id>>>3]>>>(id&7))&1;
				this.sum+=(this.pair>>>(bit*8))&255;
			} else this.sum+=this.counts[id];
			this.measured++;
		}
		this.end+=n+1;
		if(++this.rows>=1000 && this.end-this.start>=65536) this.cut();
	}
	seal() {
		if(this.rows) this.cut();
	}
	get needsLines() {return this.valid && !this.uniform && !this.linePtr;}
	// Tuple (source start, size, destination start) per member. Bound the
	// WASM staging buffer even if a gather window is tens of MiB.
	measure(input:Uint8Array, triples:Uint32Array, count:number) {
		const {ranges,metrics}=this.index;
		const wasm=this.reader;
		let page=0;
		for(let first=0;first<count && this.needsLines;) {
			const base=triples[first*3];
			let last=first+1;
			while(last<count && triples[last*3]+triples[last*3+1]-base<=256*1024) last++;
			const high=triples[last*3-3]+triples[last*3-2],n=last-first;
			const header=8*n;
			const ptr=wasm.input(header+high-base);
			const view=new DataView(wasm.memory.buffer,ptr,header);
			for(let i=0;i<n;i++) {
				const at=(first+i)*3;
				view.setUint32(i*8,triples[at]-base,true);
				view.setUint32(i*8+4,triples[at+1],true);
			}
			new Uint8Array(wasm.memory.buffer,ptr+header,high-base).set(input.subarray(base,high));
			const address=wasm.line_batch(n);
			if(!address) {this.valid=false;return;}
			const lines=new Uint32Array(wasm.memory.buffer,address,n);
			for(let i=0;i<n;i++) {
				const dest=triples[(first+i)*3+2];
				if(!ranges[page] || dest<ranges[page][0] || dest>=ranges[page][1]) {
					let lo=0,hi=ranges.length;
					while(lo<hi) {
						const mid=(lo+hi)>>>1;
						if(dest>=ranges[mid][1]) lo=mid+1;
						else hi=mid;
					}
					page=lo;
				}
				if(!ranges[page] || dest<ranges[page][0]) {this.valid=false;return;}
				metrics[page][1]+=lines[i];
			}
			this.measured+=n;
			first=last;
		}
	}
	finish(count:number,publish?:SortedSource["publish"]) {
		this.seal();
		if(this.valid && count && (this.uniform || this.measured===count)) publish?.(this.index);
	}
}

// Large runs receive more of the pool. A square-root weight balances
// the marginal reduction in writes. Short runs need only their exact size.
export function bucketSizes(offsets:number[],total:number) {
	const sizes=offsets.map((start,i)=>(offsets[i+1]??total)-start);
	const caps=sizes.map(n=>Math.min(n,2048));
	let left=(4<<20)-caps.reduce((a,b)=>a+b,0);
	while(left>=offsets.length) {
		const weights=sizes.map((size,i)=>caps[i]<Math.min(size,2<<20)?Math.sqrt(size):0);
		const sum=weights.reduce((a,b)=>a+b,0);
		if(!sum) break;
		const budget=left;
		for(let i=0;i<caps.length;i++) {
			const add=Math.min(sizes[i]-caps[i],(2<<20)-caps[i],Math.floor(budget*weights[i]/sum));
			caps[i]+=add;
			left-=add;
		}
		if(left===budget) break;
	}
	// Reclaim space that cannot save a write (a partially filled tail).
	// Spend it on the cheapest next whole write, within the same pool.
	const offers:{i:number;cost:number}[]=[];
	for(let i=0;i<sizes.length;i++) {
		const n=Math.ceil(sizes[i]/caps[i]);
		if(n<=1) continue;
		const tight=Math.max(2048,Math.ceil(sizes[i]/n));
		left+=caps[i]-tight;
		caps[i]=tight;
		const next=Math.ceil(sizes[i]/(n-1));
		if(next<=2<<20) offers.push({i,cost:next-tight});
	}
	offers.sort((a,b)=>a.cost-b.cost);
	for(const {i,cost} of offers) {
		if(cost>left) break;
		left-=cost;
		caps[i]+=cost;
	}
	return caps;
}
