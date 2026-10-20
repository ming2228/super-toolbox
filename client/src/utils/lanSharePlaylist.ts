export type Episode = {name: string; path: string};

export function buildPlaylist(entries: {name: string; displayName?: string; type: "dir" | "file"; isVideo: boolean}[], folder: string): Episode[] {
	const order = new Intl.Collator("zh-CN", {numeric: true, sensitivity: "base"});
	return entries.filter(entry => entry.type === "file" && entry.isVideo)
		.sort((a, b) => order.compare(a.name, b.name))
		.map(entry => ({name: entry.displayName || entry.name, path: folder ? `${folder}/${entry.name}` : entry.name}));
}

export function adjacentEpisode(episodes: Episode[], current: string, direction: -1 | 1): Episode | undefined {
	const index = episodes.findIndex(episode => episode.path === current);
	return index < 0 ? undefined : episodes[index + direction];
}
