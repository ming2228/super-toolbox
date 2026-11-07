import {useEffect, useRef, useState} from "react";
import {InputNumber} from "antd";

/** Commit a numeric edit once, rather than resizing on every partial keystroke. */
export default function ImageNumberInput({value, onCommit, min, max, label, disabled}: {
	value: number; onCommit: (value: number) => number | false | void; min?: number; max?: number; label: string; disabled?: boolean;
}) {
	const [draft,setDraft]=useState<number | null>(value);
	const cancelled=useRef(false);
	useEffect(()=>setDraft(value),[value]);
	return <InputNumber aria-label={label} min={min} max={max} precision={0} value={draft} disabled={disabled}
		onFocus={()=>{cancelled.current=false;}}
		onChange={setDraft}
		onKeyDown={event=>{
			if(event.key==="Escape") {cancelled.current=true;setDraft(value);event.currentTarget.blur();}
			if(event.key==="Enter") event.currentTarget.blur();
		}}
		onBlur={()=>{
			if(cancelled.current || draft==null || !Number.isFinite(draft)) {setDraft(value);return;}
			const next=Math.min(max ?? Infinity,Math.max(min ?? -Infinity,Math.round(draft)));
			setDraft(next);
			if(next!==value) {
				const committed=onCommit(next);
				if(committed===false) setDraft(value);
				else if(typeof committed==="number") setDraft(committed);
			}
		}}/>;
}
