// Parse one RESP command at a time, including fragmented or pipelined requests.
export function parseCommand(buffer) {
    const first = buffer.indexOf("\r\n");
    if (first < 0) return;
    const count = Number(buffer.toString("ascii", 1, first));
    let offset = first + 2;
    const parts = [];
    for (let i = 0; i < count; i++) {
        const end = buffer.indexOf("\r\n", offset);
        if (end < 0) return;
        const size = Number(buffer.toString("ascii", offset + 1, end));
        if (buffer.length < end + 2 + size + 2) return;
        parts.push(buffer.toString("utf8", end + 2, end + 2 + size));
        offset = end + 2 + size + 2;
    }
    return {parts, offset};
}
