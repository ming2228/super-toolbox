import {compileQuery, matchingRanges, searchRow, type LogQuery, type LogPreviewLine} from "../utils/logAnalyzer";

type Row = LogPreviewLine & {fileId?: number; whole?: string; from?: number};

// Formatting a visible page can involve arbitrary regular expressions too.
// Keep that work off the WebView UI thread.
self.onmessage = ({data}: MessageEvent<{id: number; query: LogQuery; rows: Row[]}>) => {
	const {id, query, rows} = data;
	try {
		const pattern = compileQuery(query);
		const result = rows.map(({whole, from = 0, ...line}) => {
			if (line.fileId !== undefined && line.ranges) return line;
			if (line.fileId !== undefined) return searchRow(line.fileId, line.number, line.text, pattern);
			const ranges = matchingRanges(whole ?? line.text, pattern);
			return {...line, ranges: whole === undefined ? ranges : ranges
				.filter(([a, b]) => a < from + line.text.length && b > from)
				.map(([a, b]) => [Math.max(0, a - from), Math.min(line.text.length, b - from)])};
		});
		self.postMessage({id, result});
	} catch (error) {
		self.postMessage({id, error: String(error)});
	}
};
