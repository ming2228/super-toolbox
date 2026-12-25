import {pickServerDirectory} from "../../utils/serverPathPicker.ts";
import {randomId} from "../../utils/randomId.ts";
import {reportBatchError, useBatchOutput} from './useBatchOutput.ts';
import {useEffect,useRef,useState,type ChangeEvent,type DragEvent} from 'react';
import {Alert,App,Button,Flex,Input,Progress,Table,Tag,Typography} from 'antd';
import {DeleteOutlined,FolderOpenOutlined,UploadOutlined} from '@ant-design/icons';
import {createBatchSettings,validateBatchSettings,type BatchFileResult,type ImageBatchJob} from '../../../../shared/imageBatch.ts';
import {imageBatchApi} from '../../http/imageTools.ts';
import {batchByteLimit, batchDestination, BatchOutput} from '../../utils/batchOutput.ts';
import {runClientImageBatch,type ClientImageJob} from '../../utils/imageBatchClient.ts';
import {useKeepAliveActive} from '../../layout/keepAliveActive.ts';
import ImageBatchSettings from './ImageBatchSettings.tsx';
import ImageOutputDirectoryPicker from './ImageOutputDirectoryPicker.tsx';

const ACCEPT='.jpg,.jpeg,.png,.webp,.gif,.tif,.tiff';
type SelectedFile={id:string;file:File};
type Row={id:string;name:string;size:number;status:BatchFileResult['status'];outputName?:string;width?:number;height?:number;error?:string};
const statuses:Record<Row['status'],{label:string;color:string}>={pending:{label:'等待处理',color:'default'},running:{label:'处理中',color:'processing'},completed:{label:'已保存',color:'success'},failed:{label:'失败',color:'error'},cancelled:{label:'已取消',color:'default'}};
export default function ImageBatchPanel({visible}:{visible:boolean}) {
 const {message}=App.useApp();
 const destination=batchDestination(),clientSide=destination!=='directory';
 const [settings,setSettings]=useState(createBatchSettings),[files,setFiles]=useState<SelectedFile[]>([]);
 const [pickerOpen,setPickerOpen]=useState(false),[job,setJob]=useState<ClientImageJob|null>(null),[busy,setBusy]=useState(false),[uploading,setUploading]=useState(false),[cancelling,setCancelling]=useState(false),[error,setError]=useState('');
 const [directory, setDirectory] = useBatchOutput(job, '图片处理');
 const [uploaded,setUploaded]=useState(0),[filePercent,setFilePercent]=useState(0);
 const input=useRef<HTMLInputElement>(null),mounted=useRef(true),busyRef=useRef(false);
 const operation=useRef<{id?:string;cancelled:boolean;controller:AbortController}|null>(null);
 const keepAlive=useKeepAliveActive(),active=visible && keepAlive;
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;operation.current?.controller.abort();};},[]);
 const finishBusy=()=>{busyRef.current=false;setBusy(false);setUploading(false);setCancelling(false);};
 useEffect(()=>{
  if(clientSide || !busy || uploading || !job?.id) return;
  let disposed=false,timer:ReturnType<typeof setTimeout>|undefined;
  const tick=async()=>{
   const result=await imageBatchApi.get(job.id);
   if(disposed) return;
   if(result.success && result.result) {
    setJob(result.result);
    if(result.result.status==='completed'||result.result.status==='cancelled') {finishBusy();operation.current=null;return;}
   } else {setError(result.message);if(result.code===404){finishBusy();return;}}
   timer=setTimeout(()=>void tick(),active ? 600 : 2500);
  };
  void tick();return()=>{disposed=true;if(timer)clearTimeout(timer);};
 },[active,busy,uploading,job?.id,clientSide]);
 const addFiles=(selected:File[])=>{
  if(busyRef.current) return;
  const valid=selected.filter(file=>/\.(jpe?g|png|webp|gif|tiff?)$/i.test(file.name) && file.size>0 && file.size<=64*1024*1024);
  if(valid.length!==selected.length) message.warning('已忽略不支持的文件、空文件或超过64 MiB的图片');
  if(files.length+valid.length>1000){message.warning('每个任务最多1000张图片');return;}
  setFiles(current=>[...current,...valid.map(file=>({id:randomId(),file}))]);setJob(null);setError('');
 };
 const start=async()=>{
  if(busyRef.current) return;
  if(!files.length || (!clientSide && !directory.trim())){setError(clientSide?'请添加图片':'请添加图片并选择输出目录');return;}
  let parsed;
  try {parsed=validateBatchSettings(settings);}catch(reason){setError(reason instanceof Error?reason.message:'参数无效');return;}
  busyRef.current=true;setBusy(true);setUploading(!clientSide);setCancelling(false);setError('');setJob(null);setUploaded(0);setFilePercent(0);
  const op={id:undefined as string|undefined,cancelled:false,controller:new AbortController()};operation.current=op;
  const isCurrent=()=>mounted.current && operation.current===op;
  if(clientSide) {
   try {
    const output=new BatchOutput(files.length,'图片处理',op.controller.signal);
    await runClientImageBatch(files,parsed,op.controller.signal,output,next=>{if(isCurrent())setJob(next);});
   } catch(reason) {
    if(isCurrent() && !op.cancelled)setError(reason instanceof Error?reason.message:'批量处理失败');
   } finally {
    if(isCurrent()){finishBusy();operation.current=null;}
   }
   return;
  }
  try {
   const created=await imageBatchApi.create(parsed,directory.trim());
   if(!created.success || !created.result) throw new Error(created.message);
   op.id=created.result.id;if(isCurrent())setJob(created.result);
   for(let index=0;index<files.length;index++) {
    if(op.cancelled || !isCurrent()) throw new Error('任务已取消');
    setFilePercent(0);
    const result=await imageBatchApi.upload(op.id,files[index].file,op.controller.signal,percent=>{if(mounted.current && operation.current===op)setFilePercent(percent);});
    if(op.cancelled || !isCurrent()) throw new Error('任务已取消');
    if(!result.success || !result.result) throw new Error(`${files[index].file.name}：${result.message}`);
    if(isCurrent()){setUploaded(index+1);setJob(result.result);}
   }
   if(op.cancelled || !isCurrent()) throw new Error('任务已取消');
   const started=await imageBatchApi.start(op.id);
   if(!started.success || !started.result) throw new Error(started.message);
   if(isCurrent())setJob(started.result);
  } catch(reason) {
   let cancelledJob:ImageBatchJob|null=null;
   if(op.id) {const cancelled=await imageBatchApi.cancel(op.id);if(cancelled.success)cancelledJob=cancelled.result;if(isCurrent() && cancelledJob)setJob(cancelledJob);}
   if(isCurrent()) {
    if(!op.cancelled){const detail=reason instanceof Error?reason.message:'批量处理失败';setError(detail);reportBatchError(detail);}
    if(cancelledJob && cancelledJob.status!=='cancelled' && cancelledJob.status!=='completed') {setUploading(false);setCancelling(true);}
    else finishBusy();
   }
   if(operation.current===op)operation.current=null;
  } finally {if(isCurrent())setUploading(false);}
 };
 const cancel=async()=>{
  const op=operation.current;
  if(op){op.cancelled=true;op.controller.abort();}
  setCancelling(true);
  if(clientSide) return;
  const id=op?.id ?? job?.id;
  if(!id) return;
  const result=await imageBatchApi.cancel(id);
  if(!mounted.current || operation.current!==op) return;
  if(result.success && result.result) {setJob(result.result);if(result.result.status==='cancelled'||result.result.status==='completed')finishBusy();}
  else {setError(result.message);setCancelling(false);}
 };
 const rows:Row[]=files.map((selected,index)=>{
  const result=job?.files[index];
  const status=job?.cancelRequested && (!result || result.status==='pending' || result.status==='running') ? 'cancelled' : result?.status ?? 'pending';
  return {name:selected.file.name,...result,status,id:selected.id,size:selected.file.size};
 });
 const percent=uploading?Math.round((uploaded+filePercent/100)/Math.max(1,files.length)*100):Math.round((job?.processed ?? 0)/Math.max(1,job?.total ?? 0)*100);
 const progressTitle=()=>{
  if(uploading)return `正在上传 ${Math.min(uploaded+1,files.length)} / ${files.length}`;
  if(job?.exportResult==='failed')return '任务失败';
  if(job?.exportResult==='empty')return '没有可导出的图片';
  if(job?.exportResult==='browser')return '处理完成，已发起下载';
  if(job?.exportResult==='saved')return '处理完成，已保存到本机';
  if(job?.status==='completed')return '处理完成';
  if(job?.status==='cancelled')return '任务已取消';
  if(cancelling)return clientSide?'正在取消':'正在取消，已保存的文件会保留';
  if(clientSide && job && job.processed===job.total)return '正在导出图片';
  return job?.status==='queued'?'排队等待处理':'正在处理图片';
 };
 return <Flex className="image-batch-panel" gap={16}>
  <div className="image-batch-form">
   <div className="image-batch-form-scroll"><ImageBatchSettings value={settings} onChange={setSettings} disabled={busy} colorFiles={files}/></div>
   <Flex vertical gap={10} className="image-batch-actions">
    {clientSide ? <Typography.Text type="secondary">图片仅在本机处理。单张直接{destination==='app'?'保存':'下载'}，多张打包为 ZIP。每批输出合计最多 {batchByteLimit/1024/1024} MiB。</Typography.Text> : <Flex vertical gap={8} className="image-batch-output-directory">
     <label htmlFor="image-batch-output-directory"><Typography.Text strong>输出目录</Typography.Text></label>
     <Input id="image-batch-output-directory" aria-label="批量输出目录" placeholder="输入输出目录的绝对路径" value={directory} disabled={busy} onChange={(event:ChangeEvent<HTMLInputElement>)=>setDirectory(event.target.value)}/>
     <Button block icon={<FolderOpenOutlined/>} disabled={busy} onClick={()=>pickServerDirectory(setDirectory, () => setPickerOpen(true))}>选择输出目录</Button>
     <Typography.Text type="secondary">输出到运行本工具的电脑；保留原文件，重名自动编号。</Typography.Text>
    </Flex>}
    <Typography.Text type="secondary">当前功能：{settings.operation==='resize'?'统一尺寸':settings.operation==='colorReplace'?'颜色替换':'裁切图片'}</Typography.Text>
    <Button type="primary" block disabled={busy||!files.length||(!clientSide && !directory.trim())} onClick={()=>void start()}>{settings.operation==='resize'?'开始统一尺寸':settings.operation==='colorReplace'?'开始批量替色':'开始批量裁切'}</Button>
    {busy && <Button danger block loading={cancelling} onClick={()=>void cancel()}>取消任务</Button>}
   </Flex>
  </div>
  <Flex vertical gap={16} className="image-batch-main">
   <div className="image-batch-intro"><Typography.Title level={4}>批量处理图片</Typography.Title><Typography.Text type="secondary">选择裁切图片、统一尺寸或颜色替换，每次执行一种处理。单张失败不影响其他图片。</Typography.Text></div>
   <div className={`image-batch-drop${busy?' disabled':''}`} onDragOver={(event:DragEvent)=>event.preventDefault()} onDrop={(event:DragEvent)=>{event.preventDefault();addFiles(Array.from(event.dataTransfer.files));}}>
    <UploadOutlined/><Typography.Text>拖入图片，或选择多个文件</Typography.Text><Button icon={<UploadOutlined/>} disabled={busy} onClick={()=>input.current?.click()}>选择批量图片</Button>
    <Typography.Text type="secondary">JPEG / PNG / WebP / GIF / TIFF；最多1000张，单张64 MiB，动图仅处理首帧。</Typography.Text>
    <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={(event:ChangeEvent<HTMLInputElement>)=>{if(event.target.files)addFiles(Array.from(event.target.files));event.target.value='';}}/>
   </div>
   <Flex align="center" justify="space-between" gap={12} wrap><Typography.Text type="secondary">已选择 {files.length} 张</Typography.Text><Button disabled={busy||!files.length} onClick={()=>{setFiles([]);setJob(null);setError('');}}>清空列表</Button></Flex>
   {error && <Alert type="error" title={error} showIcon closable onClose={()=>setError('')}/>}
   {(busy||job) && <div className="image-batch-progress">
    <Typography.Text strong>{progressTitle()}</Typography.Text>
    <Progress percent={percent} status={job?.exportResult==='failed'?'exception':job?.status==='cancelled'?'normal':busy?'active':job?.failed?'exception':'normal'}/>
    {job && !uploading && <Typography.Text type="secondary">已处理 {job.processed} / {job.total} · 成功 {job.succeeded} · 失败 {job.failed}{job.status==='cancelled'?' · 其余文件已停止':''}</Typography.Text>}
    {!clientSide && job?.status==='completed' && <Typography.Paragraph style={{marginBottom:0}} copyable>{job.outputDirectory}</Typography.Paragraph>}
   </div>}
   <Table<Row> size="small" rowKey="id" className="image-batch-file-table" dataSource={rows} pagination={{pageSize:20,showSizeChanger:false,hideOnSinglePage:true}} locale={{emptyText:'添加图片后，处理结果会显示在这里'}}
    columns={[
     {title:'文件名',dataIndex:'name',ellipsis:true},
     {title:'大小',width:90,render:(_:unknown,row:Row)=>`${(row.size/1024/1024).toFixed(2)} MB`},
     {title:'状态',width:100,render:(_:unknown,row:Row)=><Tag color={statuses[row.status].color}>{clientSide && row.status==='completed'?'已处理':statuses[row.status].label}</Tag>},
     {title:'输出 / 说明',render:(_:unknown,row:Row)=>row.error?<Typography.Text type="danger">{row.error}</Typography.Text>:row.outputName?<Flex vertical><Typography.Text>{row.outputName}</Typography.Text><Typography.Text type="secondary">{row.width} × {row.height}</Typography.Text></Flex>:'—'},
     {title:'',width:40,render:(_:unknown,row:Row)=><Button aria-label={`移除 ${row.name}`} type="text" icon={<DeleteOutlined/>} disabled={busy} onClick={()=>{setFiles(current=>current.filter(file=>file.id!==row.id));setJob(null);}}/>}
    ]}/>
  </Flex>
  {!clientSide && pickerOpen && <ImageOutputDirectoryPicker initial={directory} onCancel={()=>setPickerOpen(false)} onSelect={value=>{setDirectory(value);setPickerOpen(false);}}/>}
 </Flex>;
}
