import {Checkbox,ColorPicker,Flex,Select,Slider,Typography,type CheckboxChangeEvent} from 'antd';
import type {Color} from 'antd/es/color-picker';
import type {BatchCrop} from '../../../../shared/imageBatch.ts';
import NumberField from './ImageBatchNumberField.tsx';

type Props={value:BatchCrop;onChange:(value:BatchCrop)=>void;disabled:boolean;axis?:'x'|'y';labelPrefix?:string};
const fieldNames={x:'X',y:'Y',width:'宽度',height:'高度'};
const sideNames={top:'上',bottom:'下',left:'左',right:'右'};
export default function ImageBatchCropSettings({value:crop,onChange,disabled,axis,labelPrefix='批量'}:Props) {
 const change=(patch:Partial<BatchCrop>)=>onChange({...crop,...patch});
 const fields:('x'|'y'|'width'|'height')[]=axis==='y'?['y','height']:axis==='x'?['x','width']:['x','y','width','height'];
 const sides:('top'|'bottom'|'left'|'right')[]=axis==='y'?['top','bottom']:axis==='x'?['left','right']:['top','bottom','left','right'];
 return <Flex vertical gap={12}>
  <label className="image-tools-field"><span>裁切方式</span><Select aria-label={`${labelPrefix}裁切方式`} value={crop.mode} disabled={disabled} options={[{value:'none',label:'不裁切'},...(axis?[]:[{value:'free',label:'自由裁切'}]),{value:'transparent',label:'透明边缘'},{value:'color',label:'颜色边缘'}]} onChange={(mode:BatchCrop['mode'])=>change({mode})}/></label>
  {!axis && crop.mode==='free' && <Flex vertical gap={10}>
   <label className="image-tools-field"><span>坐标单位</span><Select aria-label={`${labelPrefix}裁切单位`} value={crop.unit} disabled={disabled} options={[{value:'pixels',label:'固定像素'},{value:'percent',label:'百分比'}]} onChange={(unit:BatchCrop['unit'])=>change({unit,x:0,y:0,width:unit==='percent'?100:800,height:unit==='percent'?100:600})}/></label>
   <div className="image-batch-number-grid">{fields.map(key=><NumberField key={key} label={`${labelPrefix}裁切${fieldNames[key]}`} value={crop[key]} disabled={disabled} percent={crop.unit==='percent'} min={key==='x'||key==='y'?0:crop.unit==='percent'?0.01:1} max={crop.unit==='percent'?100:16384} onChange={next=>change({[key]:next})}/>)}</div>
   <Typography.Text type="secondary">{crop.unit==='pixels'?'每张原图使用相同像素区域。':'坐标和大小按每张原图的宽高百分比计算。'}超出边界会截到图片边缘，完全无交集会标记失败。</Typography.Text>
  </Flex>}
  {crop.mode==='color' && <Flex vertical gap={10}>
   <Flex align="center" justify="space-between"><Typography.Text>边缘颜色（含透明度）</Typography.Text><ColorPicker aria-label={`${labelPrefix}边缘颜色`} disabled={disabled} value={`rgba(${crop.color.r},${crop.color.g},${crop.color.b},${crop.color.a/255})`} showText onChange={(color:Color)=>{const rgba=color.toRgb();change({color:{r:rgba.r,g:rgba.g,b:rgba.b,a:Math.round(rgba.a*255)}});}}/></Flex>
   <div><Typography.Text type="secondary">颜色容差 {crop.tolerance}%</Typography.Text><Slider aria-label={`${labelPrefix}颜色容差`} min={0} max={100} value={crop.tolerance} disabled={disabled} onChange={(tolerance:number)=>change({tolerance})}/></div>
  </Flex>}
  {(crop.mode==='color'||crop.mode==='transparent') && <Flex vertical gap={8}><Typography.Text type="secondary">裁切方向</Typography.Text><Flex wrap gap={12}>{sides.map(key=><Checkbox key={key} checked={crop.sides[key]} disabled={disabled} onChange={(event:CheckboxChangeEvent)=>change({sides:{...crop.sides,[key]:event.target.checked}})}>{sideNames[key]}</Checkbox>)}</Flex><Typography.Text type="secondary">{crop.mode==='transparent'?'仅去除完全透明的外边缘，保留半透明像素。':'按颜色和透明度裁去外边缘，与单图裁切规则一致。'}</Typography.Text></Flex>}
 </Flex>;
}
