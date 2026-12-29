import {useEffect, useRef, useState} from 'react';
import {usesLocalService} from '../../http/serviceContext.ts';
import appDownloads from '../../http/appDownloads.ts';
import {batchDestination} from '../../utils/batchOutput.ts';

type BatchResult = {
 id: string;
 status: string;
 failed: number;
 files: {error?: string}[];
 recordError?: string;
};

export function reportBatchError(detail: string) {
 if (usesLocalService()) window.dispatchEvent(new CustomEvent('super-toolbox-download-error', {detail}));
}

export function useBatchOutput(job: BatchResult | null, label: string) {
 const [directory, setDirectory] = useState('');
 const notified = useRef('');
 useEffect(() => {
  if (!usesLocalService() || batchDestination() !== 'directory') return;
  let disposed = false;
  void appDownloads.directory().then(({success, result, message}) => {
   if (disposed) return;
   if (success) setDirectory(current => current || result.directory);
   else reportBatchError(message || '无法读取下载目录，请手动选择');
  });
  return () => {disposed = true;};
 }, []);
 useEffect(() => {
  if (!job || (job.status !== 'completed' && job.status !== 'cancelled') || notified.current === job.id) return;
  if (!job.failed && !job.recordError) return;
  notified.current = job.id;
  const errors = [];
  if (job.failed) {
   const reason = job.files.find(file => file.error)?.error;
   errors.push(label + '有 ' + job.failed + ' 个文件失败' + (reason ? '，首个错误为 ' + reason : ''));
  }
  if (job.recordError) errors.push(job.recordError);
  reportBatchError(errors.join('。'));
 }, [job, label]);
 return [directory, setDirectory] as const;
}
