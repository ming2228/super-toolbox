import {useEffect, useState} from 'react';
import {Alert, Flex, Select, Spin, Typography} from 'antd';
import type {ColorReplaceSettings,ImagePalette} from '../../../../shared/imageColorReplace.ts';
import {imageBatchApi} from '../../http/imageTools.ts';
import {batchDestination} from '../../utils/batchOutput.ts';
import {readClientColorReference} from '../../utils/imageBatchClient.ts';
import type {PixelBuffer} from '../../utils/imageToolsTypes.ts';
import {ImageColorReplaceEditor, ImageColorReplacePreview} from './ImageColorReplaceEditor.tsx';

export type ColorReferenceFile = {id: string; file: File};
async function readReference(file: File, signal: AbortSignal) {
 if (batchDestination() !== 'directory') return readClientColorReference(file, signal);
 const {success, result, message} = await imageBatchApi.colorReference(file, signal);
 if (!success || !result) throw new Error(message);
 return {preview: {...result.preview, data: new Uint8ClampedArray(result.preview.data)}, palette: result.palette};
}
export default function ImageBatchColorReplaceSettings({value, onChange, files, disabled}: {
 value: ColorReplaceSettings; onChange: (value: ColorReplaceSettings) => void; files: ColorReferenceFile[]; disabled: boolean;
}) {
 const [referenceId, setReferenceId] = useState('');
 const [source, setSource] = useState<PixelBuffer | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(false);
 const [palette,setPalette]=useState<ImagePalette | undefined>();
 const reference = files.find(item=>item.id===referenceId) ?? files[0];
 const file = reference?.file;
 useEffect(()=>{
  let disposed=false; const controller=new AbortController(); setSource(null); setPalette(undefined); setError('');
  if(!file) {setLoading(false); return;}
  setLoading(true);
  void readReference(file,controller.signal).then(result=>{
   if(disposed) return;
   setSource(result.preview);setPalette(result.palette);
  }).catch(reason=>{if(!disposed)setError(reason instanceof Error?reason.message:'参考图读取失败');})
   .finally(()=>{if(!disposed)setLoading(false);});
  return()=>{disposed=true;controller.abort();};
 },[file]);
 return <Flex vertical gap={12}>
  <Typography.Text type="secondary">全部图片共用下方“原色 → 目标色”规则，不匹配的颜色保持不变。</Typography.Text>
  <label className="image-tools-field"><span>参考图片</span><Select aria-label="替色参考图片" value={reference?.id} disabled={disabled || !files.length}
   placeholder="先在右侧添加图片" options={files.map(item=>({value:item.id,label:item.file.name}))} onChange={setReferenceId}/></label>
  <Spin spinning={loading}>
   <ImageColorReplaceEditor prefix="批量" value={value} onChange={onChange} source={source} palette={palette} disabled={disabled || loading}/>
  </Spin>
  {error && <Alert type="error" title={error} showIcon/>}
  <ImageColorReplacePreview source={source} settings={value}/>
 </Flex>;
}
