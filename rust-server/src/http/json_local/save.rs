use super::*;
use ring::digest::{Context, SHA256};
use std::io::{self, Write};
use tempfile::NamedTempFile;

// Keep in sync with client/src/utils/jsonPages.ts.
const PAGE_THRESHOLD: u64 = 10 * 1024 * 1024;
const WRITE: Failure = (500, "无法保存本地文件，请检查写入权限和磁盘空间");
const BAD_JSON: Failure = (400, "无法解析文件，请检查 UTF-8 编码和 JSON 格式");

fn metadata(db: &Connection, id: &str) -> Result<Value> {
    let raw: String = db
        .query_row("SELECT meta FROM files WHERE id=?", [id], |r| r.get(0))
        .map_err(|_| STORAGE)?;
    serde_json::from_str(&raw).map_err(|_| STORAGE)
}

fn check_revision(source: &Source, body: &Value) -> Result<()> {
    let revision = body["revision"].as_u64().ok_or(INVALID)?;
    if revision != source.revision {
        return Err(STALE);
    }
    Ok(())
}

fn prefs(meta: &Value) -> Result<Value> {
    let mut prefs = meta["prefs"].as_object().ok_or(INVALID)?.clone();
    prefs.remove("undo");
    Ok(Value::Object(prefs))
}

// Hash the same stream that is parsed. Comparing just size and mtime can
// miss a replacement copied from another file with preserved timestamps.
fn scan(file: &mut File, size: u64, known: Option<&Value>) -> Result<(Value, Vec<u8>)> {
    struct Hashed<'a>(&'a mut File, Context);
    impl Read for Hashed<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let n = self.0.read(buf)?;
            self.1.update(&buf[..n]);
            Ok(n)
        }
    }
    file.rewind().map_err(|_| MISSING)?;
    let mut reader = Hashed(file, Context::new(&SHA256));
    let index = if let Some(known) = known {
        if io::copy(&mut (&mut reader).take(size), &mut io::sink()).map_err(|_| MISSING)? != size {
            return Err(CHANGED);
        }
        known.clone()
    } else {
        super::super::json_compute::index_reader((&mut reader).take(size)).map_err(|_| BAD_JSON)?
    };
    // Bind byte offsets to the exact server-generated index. A matching
    // fingerprint lets subsequent saves skip parsing the original again.
    if size > PAGE_THRESHOLD {
        reader.1.update(&size.to_le_bytes());
        reader.1.update(index.to_string().as_bytes());
    }
    Ok((index, reader.1.finish().as_ref().to_vec()))
}

fn fingerprint(db: &Connection, id: &str) -> Result<Option<Vec<u8>>> {
    db.query_row(
        "SELECT digest FROM fingerprints WHERE file_id=?",
        [id],
        |r| r.get(0),
    )
    .optional()
    .map_err(|_| STORAGE)
}

pub(super) fn index(db: &Connection, id: &str) -> Result<Value> {
    let source = Source::load(db, id)?;
    let mut file = source.open_file(false)?;
    let (index, digest) = scan(&mut file, source.size, None)?;
    source.check(&file.metadata().map_err(|_| MISSING)?)?;
    source.check(&picker::inspect_json(&source.path).map_err(|_| MISSING)?)?;
    // Cache only the first picker scan. Reading an index must never reset
    // conflict detection on an existing document.
    db.execute(
        "INSERT OR IGNORE INTO fingerprints(file_id,digest)
        SELECT id,? FROM files WHERE id=? AND revision=? AND meta='null'",
        params![digest, id, source.revision],
    )
    .map_err(|_| STORAGE)?;
    Ok(index)
}

fn remember(db: &Connection, id: &str, digest: &[u8]) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO fingerprints(file_id,digest) VALUES(?,?)",
        params![id, digest],
    )
    .map_err(|_| STORAGE)?;
    Ok(())
}

pub(super) fn preferences(db: &mut Connection, id: &str, body: &Value) -> Result<Value> {
    let source = Source::load(db, id)?;
    check_revision(&source, body)?;
    if body.get("change").is_some() || body.get("part").is_some() {
        return Err(INVALID);
    }
    let mut meta = metadata(db, id)?;
    let mut digest = None;
    if meta.is_null() {
        let mut file = source.open_file(false)?;
        let baseline = fingerprint(db, id)?;
        let known = baseline.as_ref().map(|_| &body["meta"]["index"]);
        let (index, hash) = scan(&mut file, source.size, known)?;
        if baseline.is_some_and(|prev| prev != hash) {
            return Err(CHANGED);
        }
        digest = Some(hash);
        meta = json!({"version":1,"bytes":source.size,"changed":[],
            "updatedAt":body["meta"]["updatedAt"].as_u64().ok_or(INVALID)?});
        if source.size > PAGE_THRESHOLD {
            if index != body["meta"]["index"] {
                return Err(INVALID);
            }
            meta["index"] = index;
        }
    }
    meta["prefs"] = prefs(&body["meta"])?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| STORAGE)?;
    check_revision(&Source::load(&tx, id)?, body)?;
    if let Some(hash) = digest {
        remember(&tx, id, hash.as_ref())?;
    }
    tx.execute(
        "UPDATE files SET meta=?, revision=revision+1 WHERE id=?",
        params![meta.to_string(), id],
    )
    .map_err(|_| STORAGE)?;
    tx.commit().map_err(|_| STORAGE)?;
    Ok(json!({"revision":source.revision+1}))
}

fn copy_range(file: &mut File, out: &mut File, len: u64) -> Result<()> {
    if io::copy(&mut file.take(len), out).map_err(|_| WRITE)? != len {
        return Err(CHANGED);
    }
    Ok(())
}

fn stage(source: &Source, file: &mut File, index: &Value, body: &Value) -> Result<NamedTempFile> {
    let mut parts = std::collections::BTreeMap::new();
    for change in body["parts"].as_array().ok_or(INVALID)? {
        let part = change["part"]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or(INVALID)?;
        if parts
            .insert(part, change["text"].as_str().ok_or(INVALID)?)
            .is_some()
        {
            return Err(INVALID);
        }
    }
    if parts.is_empty() {
        return Err(INVALID);
    }
    let permissions = file.metadata().map_err(|_| MISSING)?.permissions();
    if permissions.readonly() {
        return Err(READ_ONLY);
    }
    let mut tmp = NamedTempFile::new_in(source.path.parent().ok_or(INVALID)?).map_err(|_| WRITE)?;
    let out = tmp.as_file_mut();
    file.rewind().map_err(|_| MISSING)?;
    if source.size <= PAGE_THRESHOLD {
        if parts.len() != 1 {
            return Err(INVALID);
        }
        let text = parts.get(&0).ok_or(INVALID)?;
        let mut prefix = [0; 3];
        if source.size >= 3 {
            file.read_exact(&mut prefix).map_err(|_| CHANGED)?;
            if prefix == *b"\xef\xbb\xbf" {
                out.write_all(&prefix).map_err(|_| WRITE)?;
            }
        }
        out.write_all(text.as_bytes()).map_err(|_| WRITE)?;
    } else {
        if index["array"] != true && index["object"] != true {
            return Err((400, "原文分段为只读，无法保存"));
        }
        let mut offset = 0;
        for (part, text) in parts {
            let range = &index["ranges"][part];
            let start = range[0].as_u64().ok_or(INVALID)?;
            let end = range[1].as_u64().ok_or(INVALID)?;
            copy_range(file, out, start - offset)?;
            out.write_all(text.as_bytes()).map_err(|_| WRITE)?;
            file.seek(SeekFrom::Start(end)).map_err(|_| MISSING)?;
            offset = end;
        }
        copy_range(file, out, source.size - offset)?;
    }
    out.set_permissions(permissions).map_err(|_| WRITE)?;
    out.sync_all().map_err(|_| WRITE)?;
    Ok(tmp)
}

#[cfg(windows)]
fn persist(tmp: tempfile::TempPath, path: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        ReplaceFileW, SetFileAttributesW, FILE_ATTRIBUTE_NORMAL,
    };
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>()
    };
    let from = wide(&tmp);
    let to = wide(path);
    // ReplaceFileW preserves the destination ACL. Keep both NUL-terminated
    // paths alive for the calls and fail if the security metadata can't merge.
    unsafe {
        if SetFileAttributesW(from.as_ptr(), FILE_ATTRIBUTE_NORMAL) == 0
            || ReplaceFileW(
                to.as_ptr(),
                from.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ) == 0
        {
            return Err(WRITE);
        }
    }
    Ok(())
}

pub(super) fn replace(db: &mut Connection, id: &str, body: &Value, refresh: bool) -> Result<Value> {
    replace_inner(db, id, body, refresh, None)
}

fn replace_inner(
    db: &mut Connection,
    id: &str,
    body: &Value,
    refresh: bool,
    upload: Option<NamedTempFile>,
) -> Result<Value> {
    let whole = upload.is_some();
    let mut source = Source::lookup(db, id)?;
    check_revision(&source, body)?;
    let current = picker::inspect_json(&source.path).map_err(|_| MISSING)?;
    if refresh {
        source.size = current.len();
        source.ns = stamp(&current)?;
    } else {
        source.check(&current)?;
    }
    let old = metadata(db, id)?;
    if !old.is_object() {
        return Err(INVALID);
    }
    let mut file = source.open_file(!refresh)?;
    let previous = if refresh { None } else { fingerprint(db, id)? };
    let known = previous.as_ref().map(|_| &old["index"]);
    let (mut original, hash) = scan(&mut file, source.size, known)?;
    let mut tmp = None;
    let (index, digest, size, ns) = if refresh {
        (original, hash, source.size, source.ns)
    } else {
        // Legacy rows without a fingerprint require a fresh range comparison.
        // Ignore only the newly derived counts, never offsets or root type.
        if previous.is_none() && old["index"].get("metrics").is_none() {
            if let Some(index) = original.as_object_mut() {
                index.remove("metrics");
            }
        }
        if previous.is_some_and(|prev| prev != hash)
            || (source.size > PAGE_THRESHOLD && original != old["index"])
        {
            return Err(CHANGED);
        }
        let mut staged = if let Some(staged) = upload {
            let permissions = file.metadata().map_err(|_| MISSING)?.permissions();
            if permissions.readonly() {
                return Err(READ_ONLY);
            }
            staged
                .as_file()
                .set_permissions(permissions)
                .map_err(|_| WRITE)?;
            staged.as_file().sync_all().map_err(|_| WRITE)?;
            staged
        } else {
            stage(&source, &mut file, &original, body)?
        };
        let stat = staged.as_file().metadata().map_err(|_| WRITE)?;
        let (index, digest) = scan(staged.as_file_mut(), stat.len(), None)?;
        // Windows finalizes last-write time when the last writer closes.
        let staged = staged.into_temp_path();
        #[cfg(windows)]
        let stat = staged.metadata().map_err(|_| WRITE)?;
        tmp = Some(staged);
        (index, digest, stat.len(), stamp(&stat)?)
    };
    let mut meta = if refresh || whole {
        json!({"prefs":prefs(&old)?,"version":old["version"].as_u64().unwrap_or(0).saturating_add(1),
            "updatedAt":std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| STORAGE)?.as_millis()})
    } else {
        let supplied = &body["meta"];
        json!({"prefs":prefs(supplied)?,"version":supplied["version"].as_u64().ok_or(INVALID)?,
            "updatedAt":supplied["updatedAt"].as_u64().ok_or(INVALID)?})
    };
    meta["bytes"] = json!(size);
    meta["changed"] = json!([]);
    if size > PAGE_THRESHOLD {
        meta["index"] = index;
    }
    // Avoid holding the SQLite writer lock during the scans or the copy.
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| STORAGE)?;
    check_revision(&Source::lookup(&tx, id)?, body)?;
    tx.execute(
        "UPDATE files SET size=?,mtime_ns=?,meta=?,revision=revision+1 WHERE id=?",
        params![size, ns, meta.to_string(), id],
    )
    .map_err(|_| STORAGE)?;
    tx.execute("DELETE FROM changes WHERE file_id=?", [id])
        .map_err(|_| STORAGE)?;
    remember(&tx, id, &digest)?;
    source.check(&file.metadata().map_err(|_| MISSING)?)?;
    let final_stat = picker::inspect_json(&source.path).map_err(|_| MISSING)?;
    source.check(&final_stat)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (
            current.dev(),
            current.ino(),
            current.ctime(),
            current.ctime_nsec(),
        ) != (
            final_stat.dev(),
            final_stat.ino(),
            final_stat.ctime(),
            final_stat.ctime_nsec(),
        ) {
            return Err(CHANGED);
        }
    }
    if let Some(tmp) = tmp {
        #[cfg(windows)]
        {
            drop(file);
            persist(tmp, &source.path)?;
        }
        #[cfg(not(windows))]
        tmp.persist(&source.path).map_err(|_| WRITE)?;
    }
    tx.commit().map_err(|_| {
        if refresh {
            STORAGE
        } else {
            (500, "原文件已保存，索引更新失败，请重新读取")
        }
    })?;
    Ok(
        json!({"id":id,"name":source.path.file_name().and_then(|n| n.to_str()),"size":size,
        "mtime":ns.div_euclid(1_000_000),"revision":source.revision+1,"meta":meta}),
    )
}

pub(super) fn preview(db: &Connection, id: &str, body: &Value) -> Result<Value> {
    let source = Source::load(db, id)?;
    check_revision(&source, body)?;
    let meta = metadata(db, id)?;
    let index = &meta["index"];
    let Some(ranges) = index["ranges"].as_array() else {
        return Ok(json!({"fallback":true}));
    };
    let edits: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM changes WHERE file_id=?)",
            [id],
            |row| row.get(0),
        )
        .map_err(|_| STORAGE)?;
    if edits {
        return Ok(json!({"fallback":true}));
    }
    let mut file = source.open_file(false)?;
    let data = crate::json_preview::preview(body, index, ranges.len(), |part| {
        let start = ranges[part][0].as_u64().ok_or(INVALID)?;
        let end = ranges[part][1].as_u64().ok_or(INVALID)?;
        if start > end || end > source.size || end - start > MAX_READ {
            return Err(INVALID);
        }
        let mut bytes = vec![0; (end - start) as usize];
        file.seek(SeekFrom::Start(start)).map_err(|_| MISSING)?;
        file.read_exact(&mut bytes).map_err(|_| CHANGED)?;
        if start == 0 && bytes.starts_with(b"\xef\xbb\xbf") {
            bytes.drain(..3);
        }
        Ok(bytes)
    })?;
    source.check(&file.metadata().map_err(|_| MISSING)?)?;
    source.check(&picker::inspect_json(&source.path).map_err(|_| MISSING)?)?;
    check_revision(&Source::lookup(db, id)?, body)?;
    Ok(data)
}

// The result may be much larger than the JSON request limit. Stage it in the
// destination directory, then run the same conflict checks and atomic commit
// as a page save. Dropping the request before EOF only removes the temp file.
pub(super) async fn upload(
    dir: PathBuf,
    id: String,
    query: HashMap<String, String>,
    req: Request,
) -> Result<Value> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;
    const TOO_LARGE: Failure = (413, "JSON 文件必须小于 4 GiB");
    const BOM: &[u8; 3] = b"\xef\xbb\xbf";
    let revision = query
        .get("revision")
        .and_then(|v| v.parse::<u64>().ok())
        .ok_or(INVALID)?;
    if !req.headers().get("content-type").is_some_and(|v| {
        v.as_bytes()
            .eq_ignore_ascii_case(b"application/octet-stream")
    }) {
        return Err((415, "请上传 JSON 文件原始字节"));
    }
    let length = req
        .headers()
        .get("content-length")
        .map(|v| {
            v.to_str()
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or(INVALID)
        })
        .transpose()?;
    if length.is_some_and(|n| n > u32::MAX as u64) {
        return Err(TOO_LARGE);
    }
    let body = json!({"revision":revision});
    let (dir, id, body, staged, bom) = tokio::task::spawn_blocking(move || {
        let db = open(&dir)?;
        let source = Source::load(&db, &id)?;
        check_revision(&source, &body)?;
        let mut file = source.open_file(true)?;
        if file
            .metadata()
            .map_err(|_| MISSING)?
            .permissions()
            .readonly()
        {
            return Err(READ_ONLY);
        }
        let mut prefix = [0; 3];
        if source.size >= 3 {
            file.read_exact(&mut prefix).map_err(|_| CHANGED)?;
        }
        let staged =
            NamedTempFile::new_in(source.path.parent().ok_or(INVALID)?).map_err(|_| WRITE)?;
        Ok((dir, id, body, staged, &prefix == BOM))
    })
    .await
    .map_err(|_| STORAGE)??;
    let (file, path) = staged.into_parts();
    let mut writer =
        tokio::io::BufWriter::with_capacity(1024 * 1024, tokio::fs::File::from_std(file));
    if bom {
        writer.write_all(BOM).await.map_err(|_| WRITE)?;
    }
    let mut stream = req.into_body().into_data_stream();
    let mut prefix = Vec::with_capacity(3);
    let mut received = 0u64;
    while let Some(frame) = stream.next().await {
        let frame = frame.map_err(|_| INVALID)?;
        received += frame.len() as u64;
        if received > u32::MAX as u64 {
            return Err(TOO_LARGE);
        }
        let mut bytes = frame.as_ref();
        if prefix.len() < 3 {
            let n = (3 - prefix.len()).min(bytes.len());
            prefix.extend_from_slice(&bytes[..n]);
            bytes = &bytes[n..];
            if prefix.len() == 3 && prefix != BOM {
                writer.write_all(&prefix).await.map_err(|_| WRITE)?;
            }
        }
        writer.write_all(bytes).await.map_err(|_| WRITE)?;
    }
    if length.is_some_and(|n| n != received) {
        return Err(INVALID);
    }
    if prefix.len() < 3 {
        writer.write_all(&prefix).await.map_err(|_| WRITE)?;
    }
    writer.flush().await.map_err(|_| WRITE)?;
    let staged = NamedTempFile::from_parts(writer.into_inner().into_std().await, path);
    tokio::task::spawn_blocking(move || {
        if staged.as_file().metadata().map_err(|_| WRITE)?.len() > u32::MAX as u64 {
            return Err(TOO_LARGE);
        }
        let mut db = open(&dir)?;
        replace_inner(&mut db, &id, &body, false, Some(staged))
    })
    .await
    .map_err(|_| STORAGE)?
}
