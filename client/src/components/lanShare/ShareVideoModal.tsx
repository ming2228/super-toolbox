import {useEffect, useState} from "react";
import {Modal} from "antd";
import localFiles, {playbackUrl} from "../../http/localFiles.ts";
import {adjacentEpisode, buildPlaylist} from "../../utils/lanSharePlaylist.ts";
import type {Episode} from "../../utils/lanSharePlaylist.ts";
import PlyrPlayer from "../PlyrPlayer.tsx";
import PlayerEpisodeMenu from "./PlayerEpisodeMenu.tsx";

export default function ShareVideoModal({project, path, onChange, onClose}: {
	project: string;
	path: string;
	onChange: (path: string) => void;
	onClose: () => void;
}) {
	const folder = path.split("/").slice(0, -1).join("/");
	const [episodes, setEpisodes] = useState<Episode[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [retry, setRetry] = useState(0);
	const [autoNext, setAutoNext] = useState(true);
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError("");
		setEpisodes([]);
		void localFiles.listDir(project, folder).then(res => {
			if (cancelled) return;
			if (res.code !== 200 || !Array.isArray(res.result?.entries)) {
				throw new Error(res.message || "无法读取同文件夹的视频");
			}
			setEpisodes(buildPlaylist(res.result.entries, folder));
		}).catch(err => {
			if (!cancelled) setError(err instanceof Error ? err.message : "选集加载失败");
		}).finally(() => {
			if (!cancelled) setLoading(false);
		});
		return () => { cancelled = true; };
	}, [project, folder, retry]);

	const next = adjacentEpisode(episodes, path, 1);
	return (
		<Modal open title={path.split("/").pop() || "播放"} footer={null} width={1280} onCancel={onClose} className="share-video-modal">
			<PlyrPlayer src={playbackUrl(project, path)} autoPlay projectId={project} relPath={path}
				autoNext={autoNext} onAutoNextChange={setAutoNext}
				controlsAfterSettings={<PlayerEpisodeMenu episodes={episodes} currentPath={path} loading={loading} error={error}
					onRetry={() => setRetry(value => value + 1)} onSelect={onChange} />}
				onEnded={() => { if (autoNext && next) onChange(next.path); }} />
		</Modal>
	);
}
