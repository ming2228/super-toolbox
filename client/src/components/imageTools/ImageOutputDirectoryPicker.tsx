import {useRef,useState,type ChangeEvent} from 'react';
import {Alert,Button,Flex,Input,Modal,Spin,Typography} from 'antd';
import {ArrowUpOutlined,FolderOutlined} from '@ant-design/icons';
import localFiles,{type HostFsBrowseResult} from '../../http/localFiles.ts';

export default function ImageOutputDirectoryPicker({initial,onSelect,onCancel,title='选择图片输出目录'}:{initial:string;onSelect:(path:string)=>void;onCancel:()=>void;title?:string}) {
 const [browse,setBrowse]=useState<HostFsBrowseResult|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(false),[path,setPath]=useState(initial);
 const generation=useRef(0),started=useRef(false);
 const load=async(value:string)=>{
  const current=++generation.current;setLoading(true);setError('');
  const result=await localFiles.browseHostFs(value);
  if(current!==generation.current) return;
  if(result.success && result.result){setBrowse(result.result);setPath(result.result.path);}else setError(result.message);
  setLoading(false);
 };
 // Initial fetching happens on the modal's first completed open, not in render.
 return <Modal open title={title} width={620} okText="使用此目录" cancelText="取消" onCancel={onCancel}
  onOk={()=>{if(browse?.path)onSelect(browse.path);}} okButtonProps={{disabled:loading || !browse?.path}}
  afterOpenChange={open=>{if(open && !started.current){started.current=true;void load(initial);}}}>
  <Flex vertical gap={12} style={{marginTop:16}}>
   <Typography.Text type="secondary">选择运行本工具的电脑上的目录。</Typography.Text>
   <Flex gap={8}><Input aria-label="浏览目录路径" value={path} onChange={(event:ChangeEvent<HTMLInputElement>)=>setPath(event.target.value)} onPressEnter={()=>void load(path)} placeholder="输入目录绝对路径"/><Button onClick={()=>void load(path)} loading={loading}>前往</Button></Flex>
   {error && <Alert type="error" title={error} showIcon/>}
   <Button icon={<ArrowUpOutlined/>} disabled={loading || !browse || browse.parent===null} onClick={()=>{if(browse?.parent!==null)void load(browse?.parent ?? '');}}>上级目录</Button>
   <Spin spinning={loading}><div className="image-batch-directory-list">
    {browse?.entries.map(entry=><Button type="text" block key={entry.path} icon={<FolderOutlined/>} onClick={()=>void load(entry.path)}>{entry.name}</Button>)}
    {browse && !browse.entries.length && <Typography.Text type="secondary">此目录没有子目录，可直接使用。</Typography.Text>}
   </div></Spin>
   <Typography.Text copyable={!!browse?.path}>{browse?.path || '请选择盘符或目录'}</Typography.Text>
  </Flex>
 </Modal>;
}
