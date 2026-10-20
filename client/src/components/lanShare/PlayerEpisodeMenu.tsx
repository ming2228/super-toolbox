import {useEffect, useId, useRef, useState} from "react";
import type {Episode} from "../../utils/lanSharePlaylist.ts";
import "./PlayerEpisodeMenu.css";

export default function PlayerEpisodeMenu({episodes, currentPath, loading, error, onRetry, onSelect}: {
	episodes: Episode[];
	currentPath: string;
	loading: boolean;
	error: string;
	onRetry: () => void;
	onSelect: (path: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const popupId = useId();
	useEffect(() => { setOpen(false); }, [currentPath]);
	useEffect(() => {
		if (!open) return;
		const selected = rootRef.current?.querySelector<HTMLButtonElement>("[aria-current='true']")
			?? rootRef.current?.querySelector<HTMLButtonElement>(".share-player-episode-popup button");
		selected?.focus({preventScroll: true});
		selected?.scrollIntoView({block: "nearest"});
		const onPointerDown = (event: PointerEvent) => {
			if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
		};
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			setOpen(false);
			buttonRef.current?.focus();
		};
		const onFullscreen = () => setOpen(false);
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onEscape, true);
		document.addEventListener("fullscreenchange", onFullscreen);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onEscape, true);
			document.removeEventListener("fullscreenchange", onFullscreen);
		};
	}, [open]);
	return <div ref={rootRef} className="plyr__menu share-player-episode-menu">
		<button ref={buttonRef} type="button" className="plyr__control share-player-episode-toggle" aria-label="选集" title="选集"
			aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? popupId : undefined} onClick={() => setOpen(value => !value)}>选集</button>
		{open ? <div id={popupId} role="dialog" aria-label="视频选集" className="share-player-episode-popup" onKeyDown={event => event.stopPropagation()}>
			<div className="share-player-episode-heading"><span>选集</span><span>{episodes.length} 集</span></div>
			{loading ? <div className="share-player-episode-message">加载选集…</div> : error ? (
				<div className="share-player-episode-message">{error} <button type="button" onClick={onRetry}>重试</button></div>
			) : episodes.length ? <div className="share-player-episode-list">
				{episodes.map((episode, index) => <button key={episode.path} type="button" title={episode.name}
					aria-current={episode.path === currentPath ? "true" : undefined} onClick={() => {
						setOpen(false);
						buttonRef.current?.focus();
						onSelect(episode.path);
					}}><span>{index + 1}</span><span>{episode.name}</span></button>)}
			</div> : <div className="share-player-episode-message">当前文件夹没有视频</div>}
		</div> : null}
	</div>;
}
