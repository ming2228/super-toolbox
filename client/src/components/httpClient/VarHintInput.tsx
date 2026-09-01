import {useRef, useState, type ChangeEvent, type CSSProperties, type SyntheticEvent} from "react";
import {Input} from "antd";
import type {InputProps, InputRef} from "antd";
import type {TextAreaRef} from "antd/es/input/TextArea";
import {applyVarHint, filterVarNames, findOpenTemplate} from "./varHint.ts";

type Props = {
	value: string;
	onChange: (value: string) => void;
	varNames: string[];
	multiline?: boolean;
	password?: boolean;
	style?: CSSProperties;
	placeholder?: string;
	disabled?: boolean;
	rows?: number;
};

export function VarHintInput({
	value,
	onChange,
	varNames,
	multiline,
	password,
	rows = 8,
	...rest
}: Props & Omit<InputProps, "value" | "onChange" | "onSelect">) {
	const inputRef = useRef<InputRef>(null);
	const areaRef = useRef<TextAreaRef>(null);
	const [open, setOpen] = useState<{left: number; top: number; names: string[]} | null>(null);

	const getAreaEl = (): HTMLTextAreaElement | null =>
		areaRef.current?.resizableTextArea?.textArea ?? null;

	const refresh = (text: string, cursor: number) => {
		const match = findOpenTemplate(text, cursor);
		if (!match || varNames.length === 0) {
			setOpen(null);
			return;
		}
		const names = filterVarNames(varNames, match.prefix);
		if (names.length === 0) {
			setOpen(null);
			return;
		}
		setOpen({left: 0, top: 28, names});
	};

	const pick = (name: string) => {
		const el = multiline ? getAreaEl() : inputRef.current?.input;
		const cursor = el?.selectionStart ?? value.length;
		const next = applyVarHint(value, cursor, name);
		if (!next) return;
		onChange(next.text);
		setOpen(null);
		requestAnimationFrame(() => {
			const node = multiline ? getAreaEl() : inputRef.current?.input;
			node?.setSelectionRange(next.cursor, next.cursor);
			node?.focus();
		});
	};

	const list = open ? (
		<ul className="http-client-var-hint-list" style={{position: "absolute", zIndex: 20, left: 0, top: open.top}}>
			{open.names.map((n) => (
				<li key={n}>
					<button type="button" onMouseDown={(e) => { e.preventDefault(); pick(n); }}>
						{n}
					</button>
				</li>
			))}
		</ul>
	) : null;

	const onVal = (text: string, cursor: number) => {
		onChange(text);
		refresh(text, cursor);
	};

	const boxStyle: CSSProperties = {position: "relative", flex: rest.style?.flex, width: rest.style?.width ?? "100%", minWidth: rest.style?.minWidth};

	if (multiline) {
		return (
			<div style={boxStyle}>
				<Input.TextArea
					ref={areaRef}
					rows={rows}
					value={value}
					placeholder={rest.placeholder}
					disabled={rest.disabled}
					style={rest.style}
					onChange={(e) => onVal(e.target.value, e.target.selectionStart ?? e.target.value.length)}
					onSelect={(e) => refresh(value, e.currentTarget.selectionStart ?? 0)}
					onBlur={() => setOpen(null)}
				/>
				{list}
			</div>
		);
	}

	const shared = {
		value,
		placeholder: rest.placeholder,
		disabled: rest.disabled,
		style: rest.style,
		onChange: (e: ChangeEvent<HTMLInputElement>) =>
			onVal(e.target.value, e.target.selectionStart ?? e.target.value.length),
		onSelect: (e: SyntheticEvent<HTMLInputElement>) =>
			refresh(value, e.currentTarget.selectionStart ?? 0),
		onBlur: () => setOpen(null),
	};

	if (password) {
		return (
			<div style={boxStyle}>
				<Input.Password ref={inputRef} {...shared} />
				{list}
			</div>
		);
	}

	return (
		<div style={boxStyle}>
			<Input ref={inputRef} {...shared} />
			{list}
		</div>
	);
}
