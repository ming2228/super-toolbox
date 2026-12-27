// Keep only the projection order and source names. No SQL fragments are replayed.
export function exportLayout(ast) {
    if (ast?.type !== "select" || !Array.isArray(ast.columns) || !Array.isArray(ast.from)) return;
    const sources = ast.from.map(ref => ({
        alias: typeof ref.as === "string" ? ref.as : "",
        table: typeof ref.table === "string" ? ref.table : ""
    }));
    const projection = [];
    for (const {expr} of ast.columns) {
        const ref = expr?.type === "column_ref";
        const star = ref && expr.column === "*";
        if (star && !expr.table) {
            // USING and NATURAL coalesce columns and may reorder the projection.
            if (ast.from.some(t => t.using || /natural/i.test(t.join))) return;
            for (const source of sources) projection.push({...source, star:true});
        } else {
            const source = ref && expr.table ? sources.find(s => (s.alias || s.table) === expr.table)
                : ref && sources.length === 1 ? sources[0] : undefined;
            projection.push({...source, star});
        }
        if (projection.length > 4096) return;
    }
    return projection;
}
