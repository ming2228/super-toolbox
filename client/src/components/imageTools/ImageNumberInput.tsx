import {useRef, useState} from "react";
import {InputNumber} from "antd";

/** Commit a numeric edit once, rather than resizing on every partial keystroke. */
export default function ImageNumberInput({value, onCommit, min, max, label, disabled}: {
	value: number; onCommit: (value: number) => number | false | void; min?: number; max?: number; label: string; disabled?: boolean;
}) {
	const [draft,setDraft]=useState<number | null>(value);
	const [previousValue,setPreviousValue]=useState(value);
	const cancelled=useRef(false);
	// Reset external changes before committing children. An effect here makes every
	// crop move commit the old InputNumber value, then synchronously commit it again.
	if(!Object.is(previousValue,value)) {
		setPreviousValue(value);
		setDraft(value);
	}
	return <InputNumber aria-label={label} min={min} max={max} precision={0} value={draft} disabled={disabled}
		onFocus={()=>{cancelled.current=false;}}
		onChange={setDraft}
		onKeyDown={event=>{
			if(event.key==="Escape") {event.preventDefault();event.stopPropagation();cancelled.current=true;setDraft(value);event.currentTarget.blur();}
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
