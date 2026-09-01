import {useCallback, useEffect, useId, useRef, useState} from "react";
import {Popover} from "antd";
import {isTextTruncated} from "../utils/isTextTruncated.ts";

const HIDE_DELAY_MS = 280;

export type TruncatedTextPopoverProps = {
	text: string;
	className?: string;
	contentClassName?: string;
	placement?: "top" | "right";
};

export default function TruncatedTextPopover({
	text,
	className,
	contentClassName,
	placement = "right"
}: TruncatedTextPopoverProps) {
	const popoverUid = useId().replace(/:/g, "");
	const popoverRootClass = `truncated-text-popover-${popoverUid}`;
	const textRef = useRef<HTMLSpanElement>(null);
	const [open, setOpen] = useState(false);
	const hideTimerRef = useRef<number | undefined>(undefined);

	const clearHideTimer = useCallback(() => {
		if (hideTimerRef.current !== undefined) {
			window.clearTimeout(hideTimerRef.current);
			hideTimerRef.current = undefined;
		}
	}, []);

	const scheduleHide = useCallback(() => {
		clearHideTimer();
		hideTimerRef.current = window.setTimeout(() => setOpen(false), HIDE_DELAY_MS);
	}, [clearHideTimer]);

	const syncTruncation = useCallback(() => {
		const truncated = isTextTruncated(textRef.current);
		if (!truncated) {
			clearHideTimer();
			setOpen(false);
		}
		return truncated;
	}, [clearHideTimer]);

	const showIfTruncated = useCallback(() => {
		if (!syncTruncation()) return;
		clearHideTimer();
		setOpen(true);
	}, [syncTruncation, clearHideTimer]);

	useEffect(() => () => clearHideTimer(), [clearHideTimer]);

	useEffect(() => {
		const el = textRef.current;
		if (!el) return;
		syncTruncation();
		const observer = new ResizeObserver(() => syncTruncation());
		observer.observe(el);
		return () => observer.disconnect();
	}, [text, syncTruncation]);

	const wasOpenRef = useRef(false);
	useEffect(() => {
		if (open) {
			wasOpenRef.current = true;
			return;
		}
		if (!wasOpenRef.current) return;
		wasOpenRef.current = false;
		window.getSelection()?.removeAllRanges();
	}, [open]);

	useEffect(() => {
		if (!open) return;
		let cleanup: (() => void) | undefined;
		const frame = requestAnimationFrame(() => {
			const popup = document.querySelector<HTMLElement>(`.${popoverRootClass}`);
			if (!popup) return;
			const onEnter = () => clearHideTimer();
			const onLeave = () => scheduleHide();
			popup.addEventListener("mouseenter", onEnter);
			popup.addEventListener("mouseleave", onLeave);
			cleanup = () => {
				popup.removeEventListener("mouseenter", onEnter);
				popup.removeEventListener("mouseleave", onLeave);
			};
		});
		return () => {
			cancelAnimationFrame(frame);
			cleanup?.();
		};
	}, [open, popoverRootClass, clearHideTimer, scheduleHide]);

	return (
		<Popover
			open={open}
			trigger={[]}
			placement={placement}
			arrow={false}
			align={{offset: placement === "top" ? [0, -6] : [-6, 0]}}
			classNames={{root: popoverRootClass}}
			getPopupContainer={() => document.body}
			content={
				<div
					className={contentClassName ?? "truncated-text-popover-content"}
					onClick={(e) => e.stopPropagation()}
				>
					{text}
				</div>
			}
		>
			<span
				ref={textRef}
				className={["truncated-text-popover-label", className].filter(Boolean).join(" ")}
				onMouseEnter={showIfTruncated}
				onMouseLeave={scheduleHide}
			>
				{text}
			</span>
		</Popover>
	);
}
