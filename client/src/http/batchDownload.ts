import type {DownloadJob} from '../../../shared/batchDownload.ts';
import http from './defaultInstance.ts';
import {apiUrl} from './apiBase.ts';

const base = apiUrl('/batchDownload/jobs');
export const batchDownloadApi = {
 create: (input: string, outputDirectory: string, concurrency: number) => http.post<DownloadJob>(base, {input, outputDirectory, concurrency}),
 get: (id: string) => http.get<DownloadJob>(base + '/' + encodeURIComponent(id)),
 progress: (id: string, after: number) => http.get<DownloadJob>(base + '/' + encodeURIComponent(id) + '/progress/' + after),
 cancel: (id: string) => http.post<DownloadJob>(base + '/' + encodeURIComponent(id) + '/cancel')
};
