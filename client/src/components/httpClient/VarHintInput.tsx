import {useEffect, useRef, useState, type ChangeEvent, type CSSProperties, type KeyboardEvent, type SyntheticEvent} from "react";
import {Input} from "antd";
import type {InputProps, InputRef} from "antd";
import type {TextAreaRef} from "antd/es/input/TextArea";
import {applyAtHint, applyVarHint, filterMockHints, filterVarNames, findOpenAt, findOpenTemplate} from "./varHint.ts";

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
	const [open, setOpen] = useState<{left: number; top: number; names: string[]; kind: "var" | "mock"} | null>(null);
	const [active, setActive] = useState(0);
	const activeBtnRef = useRef<HTMLButtonElement | null>(null);
	const openNamesRef = useRef<string[]>([]);
	const openKindRef = useRef<"var" | "mock" | null>(null);

	const getAreaEl = (): HTMLTextAreaElement | null =>
		areaRef.current?.resizableTextArea?.textArea ?? null;

	const nativeInput = (): HTMLInputElement | HTMLTextAreaElement | null =>
		multiline ? getAreaEl() : (inputRef.current?.input ?? null);

	const closeHint = () => {
		openNamesRef.current = [];
		openKindRef.current = null;
		setOpen(null);
	};

	const showHint = (names: string[], kind: "var" | "mock") => {
		const unchanged =
			openKindRef.current === kind &&
			openNamesRef.current.length === names.length &&
			openNamesRef.current.every((n, i) => n === names[i]);
		if (!unchanged) {
			openNamesRef.current = names;
			openKindRef.current = kind;
			setActive(0);
			setOpen({left: 0, top: 28, names, kind});
			return;
		}
		setOpen((prev) => prev ?? {left: 0, top: 28, names, kind});
	};

	const refresh = (text: string, cursor: number) => {
		const tmpl = findOpenTemplate(text, cursor);
		if (tmpl && varNames.length > 0) {
			const names = filterVarNames(varNames, tmpl.prefix);
			if (names.length === 0) {
				closeHint();
				return;
			}
			showHint(names, "var");
			return;
		}
		const at = findOpenAt(text, cursor);
		if (at) {
			const names = filterMockHints(at.prefix);
			if (names.length === 0) {
				closeHint();
				return;
			}
			showHint(names, "mock");
			return;
		}
		closeHint();
	};

	useEffect(() => {
		if (!open) return;
		refresh(value, nativeInput()?.selectionStart ?? value.length);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- only re-filter when the name list changes
	}, [varNames]);

	useEffect(() => {
		activeBtnRef.current?.scrollIntoView({block: "nearest"});
	}, [active, open]);

	const pick = (name: string) => {
		const el = nativeInput();
		const cursor = el?.selectionStart ?? value.length;
		const applied =
			open?.kind === "mock" ? applyAtHint(value, cursor, name) : applyVarHint(value, cursor, name);
		if (!applied) return;
		onChange(applied.text);
		closeHint();
		requestAnimationFrame(() => {
			const node = nativeInput();
			node?.setSelectionRange(applied.cursor, applied.cursor);
			node?.focus();
		});
	};

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
		if (!open || e.nativeEvent.isComposing) return;
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setActive((i) => (i + 1) % open.names.length);
			return;
		}
		if (e.key === "ArrowUp") {
			e.preventDefault();
			setActive((i) => (i - 1 + open.names.length) % open.names.length);
			return;
		}
		if (e.key === "Enter" || e.key === "Tab") {
			e.preventDefault();
			pick(open.names[active] ?? open.names[0]);
			return;
		}
		if (e.key === "Escape") {
			e.preventDefault();
			closeHint();
		}
	};

	const list = open ? (
		<ul className="http-client-var-hint-list" style={{position: "absolute", zIndex: 20, left: 0, top: open.top}}>
			{open.names.map((n, i) => (
				<li key={n}>
					<button
						ref={i === active ? activeBtnRef : undefined}
						type="button"
						className={i === active ? "is-active" : undefined}
						onMouseEnter={() => setActive(i)}
						onMouseDown={(e) => { e.preventDefault(); pick(n); }}
					>
						{open.kind === "mock" ? `@${n}` : n}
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
					onKeyDown={onKeyDown}
					onBlur={closeHint}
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
		onKeyDown,
		onBlur: closeHint,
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
