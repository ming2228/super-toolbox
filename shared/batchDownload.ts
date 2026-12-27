export type DownloadFileStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
export type DownloadFile = {
 id: string;
 url: string;
 status: DownloadFileStatus;
 bytes: number;
 totalBytes?: number;
 outputName?: string;
 error?: string;
};
export type DownloadLog = {time: number; level: 'info' | 'success' | 'error'; message: string};
export const DEFAULT_DOWNLOAD_CONCURRENCY = 5;
export type DownloadJob = {
 id: string;
 status: 'queued' | 'running' | 'completed' | 'cancelled';
 outputDirectory: string;
 concurrency: number;
 files: DownloadFile[];
 logs: DownloadLog[];
 logCount?: number;
 total: number;
 processed: number;
 succeeded: number;
 failed: number;
 cancelRequested: boolean;
};

/** Parse JSON before splitting text so a comma inside a JSON URL is preserved. */
export function extractDownloadUrls(input: string): string[] {
 const urls: string[] = [];
 const add = (candidate: string) => {
  try {
   const url = new URL(candidate);
   if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) urls.push(candidate);
  } catch { /* Non-URL values are ignored. */ }
 };
 const text = (value: string, preserveCommas: boolean) => {
  const normalized = value.replace(/\\\//g, '/');
  if (preserveCommas && /^https?:\/\/[^\s"<>\\]+$/i.test(normalized)) {
   add(normalized); return;
  }
  for (const match of normalized.matchAll(/https?:\/\/[^\s,"<>\\{}]+/gi)) {
   const quoted = normalized[(match.index ?? 0) - 1] === "'" && match[0].endsWith("'");
   add(quoted ? match[0].slice(0, -1) : match[0]);
  }
 };
 const pending: {value: unknown; fromJson: boolean}[] = [{value: input, fromJson: false}];
 while (pending.length) {
  const {value, fromJson} = pending.pop()!;
  if (typeof value === 'string') {
   const trimmed = value.trim();
   if (!trimmed) continue;
   if (/^[\[{"]/.test(trimmed)) {
    try {pending.push({value: JSON.parse(trimmed), fromJson: true}); continue;} catch { /* Fall back to text extraction. */ }
   }
   text(trimmed, fromJson);
  } else if (Array.isArray(value)) {
   for (let index = value.length - 1; index >= 0; index--) pending.push({value: value[index], fromJson: true});
  } else if (value && typeof value === 'object') {
   const entries = Object.entries(value);
   for (let index = entries.length - 1; index >= 0; index--) {
    const [key, item] = entries[index];
    pending.push({value: item, fromJson: true}, {value: key, fromJson: true});
   }
  }
 }
 return urls;
}
