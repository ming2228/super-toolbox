import {useLayoutEffect, useRef} from "react";
import {createPortal} from "react-dom";
import {Menu, type MenuProps} from "antd";

export default function DiagramContextMenu({placement, label, items, onSelect, onClose}: {
	placement: {x: number; y: number};
	label: string;
	items: MenuProps["items"];
	onSelect: (action: string) => void;
	onClose: () => void;
}) {
	const menuRef = useRef<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		const element = menuRef.current;
		if (!element) return;
		const position = () => {
			const {width, height} = element.getBoundingClientRect();
			element.style.left = `${Math.max(0, Math.min(placement.x, window.innerWidth - width))}px`;
			element.style.top = `${Math.max(0, Math.min(placement.y, window.innerHeight - height))}px`;
		};
		position();
		element.querySelector<HTMLElement>("[role=menu]")?.focus({preventScroll: true});
		const closeOutside = (event: PointerEvent) => {
			if (event.target instanceof globalThis.Node && !element.contains(event.target)) onClose();
		};
		const closeOnEscape = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			onClose();
		};
		window.addEventListener("resize", position);
		document.addEventListener("pointerdown", closeOutside, true);
		window.addEventListener("keydown", closeOnEscape, true);
		return () => {
			window.removeEventListener("resize", position);
			document.removeEventListener("pointerdown", closeOutside, true);
			window.removeEventListener("keydown", closeOnEscape, true);
		};
	}, [onClose, placement]);

	return createPortal(
		<div ref={menuRef} className="mind-map-context-menu" onContextMenu={(event) => event.preventDefault()}>
			<Menu aria-label={label} selectable={false} items={items}
				onClick={({key}) => onSelect(key)} />
		</div>,
		document.body
	);
}
