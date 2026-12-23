import {reportBatchError, useBatchOutput} from '../components/imageTools/useBatchOutput.ts';
import {useDeferredValue, useEffect, useMemo, useRef, useState} from 'react';
import {Alert, Button, Flex, Input, Progress, Select, Typography} from 'antd';
import {DownloadOutlined, FolderOpenOutlined, StopOutlined} from '@ant-design/icons';
import {DEFAULT_DOWNLOAD_CONCURRENCY, extractDownloadUrls, type DownloadJob} from '../../../shared/batchDownload.ts';
import {batchDownloadApi} from '../http/batchDownload.ts';
import {useKeepAliveActive} from '../layout/keepAliveActive.ts';
import ImageOutputDirectoryPicker from '../components/imageTools/ImageOutputDirectoryPicker.tsx';
import './BatchDownloadPage.css';

function bytes(value: number) {
 if (value < 1024) return value + ' B';
 if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KiB';
 return (value / 1024 / 1024).toFixed(1) + ' MiB';
}

export default function BatchDownloadPage() {
 const [input, setInput] = useState('');
 const [concurrency, setConcurrency] = useState(DEFAULT_DOWNLOAD_CONCURRENCY);
 const [job, setJob] = useState<DownloadJob | null>(null);
 const [directory, setDirectory] = useBatchOutput(job, '批量下载');
 const [pickerOpen, setPickerOpen] = useState(false), [starting, setStarting] = useState(false);
 const [cancelling, setCancelling] = useState(false), [error, setError] = useState('');
 const startLock = useRef(false), logArea = useRef<HTMLDivElement>(null);
 const active = useKeepAliveActive();
 const deferredInput = useDeferredValue(input);
 const count = useMemo(() => extractDownloadUrls(deferredInput).length, [deferredInput]);
 const running = job?.status === 'running' || job?.status === 'queued';
 const busy = starting || running;

 useEffect(() => {
  if (!running || !job?.id) return;
  let disposed = false, timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
   const result = await batchDownloadApi.get(job.id);
   if (disposed) return;
   if (result.success && result.result) {
    setJob(result.result); setError('');
    if (result.result.status === 'completed' || result.result.status === 'cancelled') {setCancelling(false); return;}
   } else {
    setError('读取下载进度失败：' + result.message);
    if (result.code === 404) {setJob(null); setCancelling(false); return;}
   }
   timer = setTimeout(() => void tick(), active ? 700 : 2500);
  };
  void tick();
  return () => {disposed = true; if (timer) clearTimeout(timer);};
 }, [active, running, job?.id]);

 useEffect(() => {
  if (active && logArea.current) logArea.current.scrollTop = logArea.current.scrollHeight;
 }, [active, job?.logs.length]);

 const start = async () => {
  if (startLock.current || running) return;
  if (!directory.trim()) {setError('请选择输出目录'); return;}
  startLock.current = true; setStarting(true); setError('');
  try {
   const result = await batchDownloadApi.create(input, directory.trim(), concurrency);
   if (result.success && result.result) {setJob(result.result); setCancelling(false);}
   else {setError(result.message); reportBatchError(result.message);}
  } finally {startLock.current = false; setStarting(false);}
 };
 const cancel = async () => {
  if (!job || cancelling) return;
  setCancelling(true);
  const result = await batchDownloadApi.cancel(job.id);
  if (result.success && result.result) {
   setJob(result.result);
   if (result.result.status === 'completed' || result.result.status === 'cancelled') setCancelling(false);
  } else {
   if (result.code === 404) setJob(null);
   setError(result.message); setCancelling(false);
  }
 };
 const currentFiles = job?.files.filter(file => file.status === 'running') ?? [];
 const percent = job ? Math.round(job.processed / job.total * 100) : 0;
 const status = starting ? '正在创建下载任务' : job?.status === 'completed' ? '下载完成' : job?.status === 'cancelled' ? '任务已取消' : job?.cancelRequested ? '正在取消下载' : job?.status === 'queued' ? '排队等待下载' : job ? '正在下载' : '等待开始';
 const logs = job?.logs.slice(-500) ?? [];

 return <Flex vertical gap={18} className="batch-download-page">
  <div>
   <Typography.Text type="secondary">粘贴链接或 JSON，自动提取所有 HTTP / HTTPS 地址并发下载，单个失败不影响其他文件。</Typography.Text>
  </div>
  <Flex vertical gap={8}>
   <label htmlFor="batch-download-input"><Typography.Text strong>下载链接 / JSON</Typography.Text></label>
   <Input.TextArea id="batch-download-input" className="batch-download-input" value={input} disabled={busy}
    placeholder={'https://example.com/a.jpg, https://example.com/b.pdf\n\n{"files":["https://example.com/a.jpg"],"nested":{"url":"https://example.com/b.pdf"}}\n\n也支持转义后的 JSON 字符串'}
    onChange={event => setInput(event.target.value)} spellCheck={false}/>
   <Flex justify="space-between" gap={8} wrap>
    <Typography.Text type="secondary">支持英文逗号、换行、JSON 对象 / 数组，以及转义的 JSON 字符串；非链接内容自动忽略。</Typography.Text>
    <Typography.Text type="secondary">已识别 {count} 个链接</Typography.Text>
   </Flex>
  </Flex>
  <section className="batch-download-settings" aria-label="下载设置">
   <Typography.Title level={5} style={{margin: 0}}>下载设置</Typography.Title>
   <Flex vertical gap={8}>
    <div className="batch-download-directory">
     <Input id="batch-download-directory" aria-label="输出目录" value={directory} disabled={busy} placeholder="输入输出目录的绝对路径" onChange={event => setDirectory(event.target.value)}/>
     <Button icon={<FolderOpenOutlined/>} disabled={busy} onClick={() => setPickerOpen(true)}>选择输出目录</Button>
    </div>
    <Typography.Text type="secondary">保存到运行本工具的电脑；重名自动编号，不覆盖已有文件。</Typography.Text>
   </Flex>
   <Flex vertical gap={8}>
    <label htmlFor="batch-download-concurrency"><Typography.Text>并发数量</Typography.Text></label>
    <Select id="batch-download-concurrency" aria-label="并发数量" value={concurrency} disabled={busy} onChange={setConcurrency}
     options={Array.from({length: 10}, (_, index) => ({value: index + 1, label: String(index + 1)}))}/>
    <Typography.Text type="secondary">同时下载的文件数量，可选 1～10，默认 5。</Typography.Text>
   </Flex>
   <Flex vertical gap={8}>
    <Button type="primary" icon={<DownloadOutlined/>} loading={starting} disabled={running || !input.trim() || !directory.trim()} onClick={() => void start()}>批量下载</Button>
    {running && <Button danger icon={<StopOutlined/>} loading={cancelling || job?.cancelRequested} onClick={() => void cancel()}>取消下载</Button>}
   </Flex>
   <Typography.Text type="secondary">每批最多 5000 个链接，单个链接最长等待 5 分钟。</Typography.Text>
  </section>
  {error && <Alert type="error" title={error} showIcon/>}
  <section className="batch-download-progress" aria-label="下载进度">
   <Flex justify="space-between" gap={12} wrap>
    <Typography.Text strong>{status}</Typography.Text>
    <Typography.Text type="secondary">已处理 {job?.processed ?? 0} / {job?.total ?? 0} · 成功 {job?.succeeded ?? 0} · 失败 {job?.failed ?? 0}{job?.status === 'cancelled' ? ' · 取消 ' + job.files.filter(file => file.status === 'cancelled').length : ''}</Typography.Text>
   </Flex>
   <Progress percent={percent} status={running ? 'active' : job?.failed ? 'exception' : 'normal'}/>
   {job && <Typography.Text type="secondary">正在下载 {currentFiles.length} 个文件 · 并发上限 {job.concurrency}</Typography.Text>}
   {currentFiles.map(file => <div className="batch-download-current" key={file.id}>
    <Typography.Text ellipsis title={file.url}>{file.url}</Typography.Text>
    <Typography.Text type="secondary">已下载 {bytes(file.bytes)}{file.totalBytes ? ' / ' + bytes(file.totalBytes) : ''}</Typography.Text>
   </div>)}
   {job && <Typography.Text type="secondary">保存目录：{job.outputDirectory}</Typography.Text>}
  </section>
  <section aria-label="下载日志">
   <Flex justify="space-between" gap={8} style={{marginBottom: 10}}>
    <Typography.Text strong>进度输出日志</Typography.Text>
    <Typography.Text type="secondary">{(job?.logs.length ?? 0) > 500 ? '显示最近 500 条' : '实时输出下载日志'}</Typography.Text>
   </Flex>
   <div ref={logArea} className="batch-download-logs" role="log" aria-live="polite" aria-relevant="additions">
    {!logs.length && <span className="batch-download-log-empty">点击“批量下载”后，这里会显示开始、保存、失败和完成日志。</span>}
    {logs.map((log, index) => <div className={'batch-download-log ' + log.level} key={index}>
     <time>{new Date(log.time).toLocaleTimeString('zh-CN', {hour12: false})}</time><span>{log.message}</span>
    </div>)}
   </div>
  </section>
  {pickerOpen && <ImageOutputDirectoryPicker title="选择下载输出目录" initial={directory} onCancel={() => setPickerOpen(false)} onSelect={value => {setDirectory(value); setPickerOpen(false);}}/>}
 </Flex>;
}
