import type {ReactNode} from "react";
import {Button,ConfigProvider,InputNumber,Space} from "antd";
import {CopyOutlined,DownloadOutlined,SafetyOutlined} from "@ant-design/icons";

type Props = {
	large?:boolean; status?:ReactNode;
	saveActions?:ReactNode;
	mode?:"json"|"str";
	convert?:()=>void;
	validate?:()=>void;
	indent:number;
	setIndent:(value:number)=>void;
	format?:()=>void;
	copy?:()=>void;
	exportFile?:()=>void;
};

export default function JsonDocumentActions({large,status,saveActions,mode,convert,validate,indent,setIndent,format,copy,exportFile}:Props) {
	const conversion=mode==="str"?"转换成 JSON":"转换成 JSON 字符串";
	return <ConfigProvider componentSize="small">
		{status}
		<div className="json-document-actions" onKeyDown={event=>event.stopPropagation()}>
			{mode && <Button className="json-content-mode" disabled={!convert}
				title={convert?conversion:"大文件不支持 JSON 字符串切换"} aria-label={conversion} onClick={convert}>{mode}</Button>}
			<Button title={large?"校验全文":"校验"} aria-label="校验" disabled={!validate} icon={<SafetyOutlined/>} onClick={validate}/>
			<Space.Compact className="json-format-group" role="group" aria-label="缩进与格式化">
				<InputNumber min={0} max={10} precision={0} value={indent} disabled={!format}
					onChange={value=>setIndent(value??2)} title="缩进空格（0 = 压缩）" aria-label="缩进空格" style={{width:54}}/>
				<Button disabled={!format} onClick={format}>格式化</Button>
			</Space.Compact>
			<div className="json-file-actions">
				<Button title={copy?"复制":"大文件请选中所需内容后复制"} aria-label="复制" disabled={!copy} icon={<CopyOutlined/>} onClick={copy}/>
				<Button title={large?"导出完整文件":"导出"} aria-label="导出" disabled={!exportFile} icon={<DownloadOutlined/>} onClick={exportFile}/>
				{saveActions}
			</div>
		</div>
	</ConfigProvider>;
}
