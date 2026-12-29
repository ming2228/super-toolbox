import ts from "typescript";
import {TraceMap, decodedMappings} from "@jridgewell/trace-mapping";

// Compiler only. User code executes in the separate restricted QuickJS realm.
globalThis.compileTransform = code => {
    const result = ts.transpileModule("(function transform(data) {\n" + code + "\n})", {
        reportDiagnostics:true,
        compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext,sourceMap:true}
    });
    const diagnostic = result.diagnostics?.find(d=>d.category===ts.DiagnosticCategory.Error);
    if(diagnostic) {
        const line=diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start??0).line||1;
        return JSON.stringify({error:"第 "+line+" 行 "+ts.flattenDiagnosticMessageText(diagnostic.messageText,"\n").slice(0,2000)});
    }
    const lines = decodedMappings(new TraceMap(result.sourceMapText)).map(row=>row.filter(p=>p.length>=4).map(p=>[p[0],p[2]+1]));
    return JSON.stringify({js:result.outputText, lines});
};
