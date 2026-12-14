import {getVaultDb} from "../../../server/src/utils/vaultDb.ts";
export function progress(method,id,body){
    const db=getVaultDb();
    const hash=String(id??body?.contentMd5??"").toLowerCase();
    if(!/^[a-f0-9]{32}$/.test(hash))throw Error("无效的 contentMd5");
    if(method==="POST"&&!id){
        const {fileName,docType,pageNumber=1,numPages=0,zoom=1,scrollRatio=0}=body;
        if(!fileName?.trim()||!["pdf","docx","doc"].includes(docType))throw Error("无效的文档名称或类型");
        db.prepare(`INSERT INTO reading.document_progress
            (content_md5,file_name,doc_type,page_number,num_pages,zoom,scroll_ratio,updated_at)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(content_md5) DO UPDATE SET
            file_name=excluded.file_name,doc_type=excluded.doc_type,page_number=excluded.page_number,
            num_pages=excluded.num_pages,zoom=excluded.zoom,scroll_ratio=excluded.scroll_ratio,updated_at=excluded.updated_at`)
            .run(hash,fileName.trim(),docType,Math.max(1,Math.floor(pageNumber)),Math.max(0,Math.floor(numPages)),
                Math.min(4,Math.max(.25,Number(zoom)||1)),Math.min(1,Math.max(0,Number(scrollRatio)||0)),new Date().toISOString());
    }else if(method!=="GET"||!id)throw Error("进度参数错误");
    return db.prepare(`SELECT content_md5 AS contentMd5,file_name AS fileName,doc_type AS docType,page_number AS pageNumber,
        num_pages AS numPages,zoom,scroll_ratio AS scrollRatio,updated_at AS updatedAt
        FROM reading.document_progress WHERE content_md5=?`).get(hash)??null;
}
