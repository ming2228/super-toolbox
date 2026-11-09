import {InputNumber} from 'antd';

export default function ImageBatchNumberField({label,value,onChange,min=0,max=16384,percent=false,disabled}:{label:string;value:number;onChange:(value:number)=>void;min?:number;max?:number;percent?:boolean;disabled:boolean}) {
 return <label className="image-tools-field"><span>{label}</span><InputNumber aria-label={label} min={min} max={max} precision={percent?2:0} value={value} disabled={disabled} onChange={(next:number|null)=>{if(next!==null)onChange(next);}}/></label>;
}
