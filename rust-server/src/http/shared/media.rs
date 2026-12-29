use super::*;
use md5::{Digest, Md5};
use rusqlite::{params, Connection, OptionalExtension};
use std::process::Stdio;
use tokio::process::Command;
fn ffmpeg() -> Command {
    let executable = crate::config_env::var_os("FFMPEG")
        .map(PathBuf::from)
        .or_else(|| {
            let exe = std::env::current_exe().ok()?;
            let base = exe.parent()?;
            let resources = if cfg!(target_os = "macos") {
                base.join("../Resources")
            } else {
                base.to_owned()
            };
            let file = resources.join("media").join(if cfg!(windows) {
                "ffmpeg.exe"
            } else {
                "ffmpeg"
            });
            file.is_file().then_some(file)
        })
        .unwrap_or_else(|| PathBuf::from("ffmpeg"));
    let mut cmd = crate::background::async_command(executable);
    cmd.kill_on_drop(true)
        .stderr(Stdio::null())
        .args([
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
        ]);
    cmd
}
pub(super) async fn remux(path: PathBuf, q: Fields) -> Res<Response> {
    let mut cmd = ffmpeg();
    if let Some(t) = q
        .get("t")
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n > 0.)
    {
        cmd.arg("-ss").arg(t.to_string());
    }
    cmd.arg("-i").arg(path).args([
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-c:v",
        if q.get("transcode").is_some_and(|v| v == "1") {
            "libx264"
        } else {
            "copy"
        },
        "-c:a",
        "aac",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
    ]);
    let mut child = cmd
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "无法启动 FFmpeg")?;
    let stream = tokio_util::io::ReaderStream::new(child.stdout.take().unwrap());
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok((
        [("content-type", "video/mp4")],
        axum::body::Body::from_stream(stream),
    )
        .into_response())
}
fn open(state: &State) -> Res<Connection> {
    let db = Connection::open(state.dir.join("media-meta.db")).map_err(err)?;
    db.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS media_item(
 project_id TEXT NOT NULL,content_md5 TEXT NOT NULL,last_path TEXT NOT NULL,
 size INTEGER NOT NULL,mtime_ms INTEGER NOT NULL,duration REAL,position REAL NOT NULL DEFAULT 0,
 position_updated_at TEXT,has_cover INTEGER NOT NULL DEFAULT 0,cover_position REAL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(project_id,content_md5));
 CREATE INDEX IF NOT EXISTS idx_media_path ON media_item(project_id,last_path);
 CREATE INDEX IF NOT EXISTS idx_media_recent ON media_item(project_id,position_updated_at DESC);",
    )
    .map_err(err)?;
    let has:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('media_item') WHERE name='cover_position')",[],|r|r.get(0)).map_err(err)?;
    if !has {
        db.execute("ALTER TABLE media_item ADD COLUMN cover_position REAL", [])
            .map_err(err)?;
    }
    Ok(db)
}
fn cover(state: &State, hash: &str) -> Res<PathBuf> {
    if hash.len() != 32 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("无效 MD5".into());
    }
    Ok(state
        .dir
        .join("localFiles/covers")
        .join(format!("{hash}.jpg")))
}
fn row(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    let hash: String = r.get("content_md5")?;
    let has: bool = r.get("has_cover")?;
    Ok(
        json!({"contentMd5":hash,"lastPath":r.get::<_,String>("last_path")?,"position":r.get::<_,f64>("position")?,"duration":r.get::<_,Option<f64>>("duration")?,"hasCover":has,"coverUrl":has.then(||format!("/localFiles/meta/cover/{hash}"))}),
    )
}
fn item(db: &Connection, p: &str, hash: &str) -> Res<Value> {
    db.query_row(
        "SELECT * FROM media_item WHERE project_id=?1 AND content_md5=?2",
        params![p, hash],
        row,
    )
    .map_err(err)
}
fn file_signature(abs: &Path) -> Res<(u64, i64)> {
    let meta = abs.metadata().map_err(err)?;
    if !meta.is_file() {
        return Err("请选择文件".into());
    }
    let stamp = meta
        .modified()
        .map_err(err)?
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(err)?
        .as_millis() as i64;
    Ok((meta.len(), stamp))
}

struct CoverSource {
    path: String,
    abs: PathBuf,
    signature: (u64, i64),
}

impl CoverSource {
    fn unchanged(&self, project: &Value) -> bool {
        resolve(project, &self.path).is_ok_and(|path| {
            path == self.abs && file_signature(&path).is_ok_and(|sig| sig == self.signature)
        })
    }
}

struct Lookup {
    cached: Option<Value>,
    hash: String,
    path: String,
    size: u64,
    stamp: i64,
    has_cover: bool,
}

fn lookup(state: &State, db: &Connection, p: &Value, path: &str) -> Res<(Lookup, PathBuf)> {
    let path = path.trim_start_matches('/');
    let abs = resolve(p, path)?;
    let (size, stamp) = file_signature(&abs)?;
    let project = s(p, "id");
    let cached = db
        .query_row(
            "SELECT * FROM media_item WHERE project_id=? AND last_path=? AND size=? AND mtime_ms=?",
            params![project, path, size, stamp],
            row,
        )
        .optional()
        .map_err(err)?;
    let (hash, has_cover) = if let Some(record) = &cached {
        (
            s(record, "contentMd5").to_owned(),
            record["hasCover"] == true,
        )
    } else {
        let mut hash = Md5::new();
        std::io::copy(&mut fs::File::open(&abs).map_err(err)?, &mut hash).map_err(err)?;
        let hash = format!("{:x}", hash.finalize());
        let has_cover = cover(state, &hash)?.is_file();
        (hash, has_cover)
    };
    Ok((
        Lookup {
            cached,
            hash,
            path: path.to_owned(),
            size,
            stamp,
            has_cover,
        },
        abs,
    ))
}

fn resolve_lookup(db: &Connection, project: &str, lookup: Lookup) -> Res<Value> {
    let Lookup {
        cached,
        hash,
        path,
        size,
        stamp,
        has_cover,
    } = lookup;
    if let Some(record) = cached {
        return Ok(record);
    }
    let now = iso(SystemTime::now());
    db.execute("INSERT INTO media_item(project_id,content_md5,last_path,size,mtime_ms,created_at,updated_at,has_cover) VALUES(?1,?2,?3,?4,?5,?6,?6,?7) ON CONFLICT(project_id,content_md5) DO UPDATE SET last_path=excluded.last_path,size=excluded.size,mtime_ms=excluded.mtime_ms,updated_at=excluded.updated_at,has_cover=excluded.has_cover",params![project,hash,path,size,stamp,now,has_cover]).map_err(err)?;
    item(db, project, &hash)
}

fn resolve_item(state: &State, p: &Value, path: &str) -> Res<(Value, PathBuf)> {
    let db = open(state)?;
    let (lookup, abs) = lookup(state, &db, p, path)?;
    Ok((resolve_lookup(&db, s(p, "id"), lookup)?, abs))
}
fn valid_cover(bytes: &[u8]) -> bool {
    bytes.len() <= 2097152 && bytes.starts_with(&[255, 216, 255])
}
fn write_cover(state: &State, hash: &str, bytes: &[u8]) -> Res<()> {
    let path = cover(state, hash)?;
    if !valid_cover(bytes) {
        return Err("仅支持 2 MiB 内的 JPEG 封面".into());
    }
    let dir = path.parent().unwrap();
    fs::create_dir_all(dir).map_err(err)?;
    let mut temp = NamedTempFile::new_in(dir).map_err(err)?;
    temp.write_all(bytes).map_err(err)?;
    temp.persist(path).map_err(err)?;
    Ok(())
}

fn save_cover(state: &State, p: &str, hash: &str, bytes: &[u8], pos: Option<f64>) -> Res<()> {
    let db = open(state)?;
    item(&db, p, hash)?;
    write_cover(state, hash, bytes)?;
    mark_cover(&db, p, hash, pos)
}

fn mark_cover(db: &Connection, p: &str, hash: &str, pos: Option<f64>) -> Res<()> {
    db.execute("UPDATE media_item SET has_cover=1,cover_position=COALESCE(?,cover_position),updated_at=? WHERE project_id=? AND content_md5=?",params![pos,iso(SystemTime::now()),p,hash]).map_err(err)?;
    Ok(())
}
async fn frame(path: &Path, pos: f64) -> Res<Vec<u8>> {
    let mut cmd = ffmpeg();
    cmd.arg("-ss")
        .arg(pos.to_string())
        .arg("-i")
        .arg(path)
        .args([
            "-frames:v",
            "1",
            "-vf",
            "scale=480:-2",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "pipe:1",
        ]);
    let output = tokio::time::timeout(std::time::Duration::from_secs(25), cmd.output())
        .await
        .map_err(err)?
        .map_err(err)?;
    Ok(output.stdout)
}

async fn extract(state: &State, project: &str, hash: &str, path: &Path, pos: f64) -> Res<()> {
    let bytes = frame(path, pos).await?;
    save_cover(state, project, hash, &bytes, Some(pos))
}

const COVER_BATCH: usize = 8;

fn resolve_batch(
    state: &State,
    db: &mut Connection,
    p: &Value,
    paths: &[Value],
) -> Res<Vec<(Value, CoverSource)>> {
    let entries: Vec<_> = paths
        .iter()
        .filter_map(|v| lookup(state, db, p, v.as_str()?).ok())
        .collect();
    // Hashing and file system access must finish before taking the write lock.
    let tx = db.transaction().map_err(err)?;
    let mut changed = std::collections::HashSet::new();
    let records = entries
        .into_iter()
        .filter_map(|(mut entry, abs)| {
            // An earlier alias with the same content can supersede this cached path.
            if entry.cached.is_none() {
                changed.insert(entry.hash.clone());
            } else if changed.contains(&entry.hash) {
                entry.cached = None;
            }
            let source = CoverSource {
                path: entry.path.clone(),
                abs,
                signature: (entry.size, entry.stamp),
            };
            resolve_lookup(&tx, s(p, "id"), entry)
                .ok()
                .map(|record| (record, source))
        })
        .collect();
    tx.commit().map_err(err)?;
    Ok(records)
}

async fn ensure_covers(state: State, p: Value, paths: &[Value]) -> Res<Vec<Value>> {
    ensure_covers_with(
        state,
        p,
        paths,
        |path| async move { frame(&path, 1.).await },
    )
    .await
}

async fn ensure_covers_with<F: std::future::Future<Output = Res<Vec<u8>>>>(
    state: State,
    p: Value,
    paths: &[Value],
    extract_frame: impl Fn(PathBuf) -> F,
) -> Res<Vec<Value>> {
    let project = s(&p, "id");
    let mut out = Vec::new();
    let mut connection = None;
    for chunk in paths[..paths.len().min(100)].chunks(COVER_BATCH) {
        let st = state.clone();
        let proj = p.clone();
        let chunk = chunk.to_vec();
        let (mut db, records) = tokio::task::spawn_blocking(move || -> Res<_> {
            let mut db = match connection {
                Some(db) => db,
                None => open(&st)?,
            };
            let records = resolve_batch(&st, &mut db, &proj, &chunk)?;
            Ok((db, records))
        })
        .await
        .map_err(err)??;

        let mut generated = HashMap::new();
        let mut ready = Vec::new();
        for (record, source) in records {
            let hash = s(&record, "contentMd5");
            if record["hasCover"] != true && !generated.contains_key(hash) {
                // Earlier extractions may have delayed this path for several seconds.
                if !source.unchanged(&p) {
                    continue;
                }
                let Ok(bytes) = extract_frame(source.abs.clone()).await else {
                    continue;
                };
                if !valid_cover(&bytes) {
                    continue;
                }
                generated.insert(hash.to_owned(), (source, bytes));
            }
            ready.push(record);
        }
        if generated.is_empty() {
            out.extend(ready);
            connection = Some(db);
            continue;
        }
        let st = state.clone();
        let project = project.to_owned();
        let proj = p.clone();
        let (db, saved) = tokio::task::spawn_blocking(move || -> Res<_> {
            // Prefer a manual cover or end-of-playback update saved during extraction.
            generated.retain(|hash, (source, bytes)| {
                item(&db, &project, hash).is_ok_and(|current| current["hasCover"] == false)
                    && source.unchanged(&proj)
                    && write_cover(&st, hash, bytes).is_ok()
            });
            let tx = db.transaction().map_err(err)?;
            generated.retain(|hash, _| mark_cover(&tx, &project, hash, Some(1.)).is_ok());
            tx.commit().map_err(err)?;
            // Progress may change while FFmpeg is running. Preserve each input alias.
            let saved: Vec<_> = ready
                .into_iter()
                .filter_map(|record| {
                    let hash = s(&record, "contentMd5");
                    let mut current = item(&db, &project, hash).ok()?;
                    if current["hasCover"] != true {
                        return None;
                    }
                    current["lastPath"] = record["lastPath"].clone();
                    Some(current)
                })
                .collect();
            Ok((db, saved))
        })
        .await
        .map_err(err)??;
        out.extend(saved);
        connection = Some(db);
    }
    Ok(out)
}
pub(super) async fn handle(
    state: State,
    path: &[&str],
    query: Fields,
    req: Request,
    post: bool,
) -> Res<Response> {
    let op = *path.get(1).ok_or("缺少操作")?;
    if op == "cover" {
        if !post {
            let hash = *path.get(2).ok_or("缺少 MD5")?;
            let db = open(&state)?;
            let enabled = state
                .projects()?
                .iter()
                .any(|p| p["enabled"] == true && item(&db, s(p, "id"), hash).is_ok());
            if !enabled {
                return Err("封面不可访问".into());
            }
            return serve(cover(&state, hash)?, req, false).await;
        }
        let mut form = Multipart::from_request(req, &()).await.map_err(err)?;
        let mut fields = json!({});
        let mut data = None;
        while let Some(part) = form.next_field().await.map_err(err)? {
            if part.file_name().is_some() {
                data = Some(part.bytes().await.map_err(err)?)
            } else {
                let name = part.name().unwrap_or("").to_owned();
                fields[name] = json!(part.text().await.map_err(err)?)
            }
        }
        let p = state.project(s(&fields, "projectId"))?;
        let hash = s(&fields, "contentMd5");
        save_cover(&state, s(&p, "id"), hash, &data.ok_or("请选择封面")?, None)?;
        return Ok(ok(
            json!({"ok":true,"contentMd5":hash,"coverUrl":format!("/localFiles/meta/cover/{hash}")}),
        ));
    }
    let b = if post { body(req).await? } else { json!(query) };
    let p = state.project(s(&b, "projectId"))?;
    let project = s(&p, "id");
    if op == "recent" || op == "batch" {
        let db = open(&state)?;
        let mut list = vec![];
        if op == "recent" {
            let limit = s(&b, "limit").parse::<usize>().unwrap_or(30).clamp(1, 200);
            let mut stmt=db.prepare("SELECT * FROM media_item WHERE project_id=? AND position_updated_at IS NOT NULL ORDER BY position_updated_at DESC LIMIT ?").map_err(err)?;
            for r in stmt.query_map(params![project, limit], row).map_err(err)? {
                list.push(r.map_err(err)?)
            }
        } else {
            for v in b["paths"].as_array().ok_or("缺少路径")?.iter().take(5000) {
                if let Some(r) = db
                    .query_row(
                        "SELECT * FROM media_item WHERE project_id=? AND last_path=?",
                        params![project, v.as_str().unwrap_or("")],
                        row,
                    )
                    .optional()
                    .map_err(err)?
                {
                    list.push(r)
                }
            }
        }
        return Ok(ok(json!(list)));
    }
    if !post || !matches!(op, "resolve" | "progress" | "end" | "ensure-covers") {
        return Err("无效操作".into());
    }
    if op == "ensure-covers" {
        let paths = b["paths"].as_array().ok_or("缺少路径")?;
        return Ok(ok(json!(ensure_covers(state, p, paths).await?)));
    }
    let st = state.clone();
    let value = b["path"].clone();
    let proj = p.clone();
    let (record, abs) =
        tokio::task::spawn_blocking(move || resolve_item(&st, &proj, value.as_str().unwrap_or("")))
            .await
            .map_err(err)??;
    let hash = s(&record, "contentMd5");
    if op == "resolve" {
        return Ok(ok(record));
    }
    if hash != s(&b, "contentMd5") {
        return Err("媒体文件已变化".into());
    }
    let pos = b["position"]
        .as_f64()
        .filter(|v| *v >= 0.)
        .ok_or("进度无效")?;
    open(&state)?.execute("UPDATE media_item SET position=?1,duration=COALESCE(?2,duration),position_updated_at=?3,updated_at=?3 WHERE project_id=?4 AND content_md5=?5",params![pos,b["duration"].as_f64(),iso(SystemTime::now()),project,hash]).map_err(err)?;
    let updated = op == "end" && extract(&state, project, hash, &abs, pos).await.is_ok();
    let mut result = item(&open(&state)?, project, hash)?;
    result["coverUpdated"] = json!(updated);
    Ok(ok(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(count: usize) -> (tempfile::TempDir, State, Value, Vec<Value>) {
        let root = tempfile::tempdir().unwrap();
        let state = State::new(root.path().to_owned());
        let project = json!({"id":"test","folders":[{"alias":"root","rootPath":root.path()}]});
        let paths = (0..count)
            .map(|n| {
                let data = format!("video-{n}");
                fs::write(root.path().join(format!("{n}.mp4")), &data).unwrap();
                let hash = format!("{:x}", Md5::digest(data.as_bytes()));
                write_cover(&state, &hash, &[255, 216, 255, n as u8]).unwrap();
                json!(format!("root/{n}.mp4"))
            })
            .collect();
        (root, state, project, paths)
    }

    #[tokio::test]
    async fn cover_batch_skips_replacements_before_extraction_and_before_save() {
        let (root, state, project, _) = fixture(0);
        let canonical = root.path().canonicalize().unwrap();
        let files = ["first", "second", "third"].map(|name| canonical.join(name));
        for (i, file) in files.iter().enumerate() {
            fs::write(file, [i as u8]).unwrap();
        }
        let paths = [
            json!("root/first"),
            json!("root/second"),
            json!("root/third"),
        ];
        let out = ensure_covers_with(state.clone(), project, &paths, |path| {
            if path == files[0] {
                // The second file changes while the first frame is being extracted.
                fs::write(&files[1], b"replacement").unwrap();
            } else {
                assert_eq!(path, files[2]);
                // Same size, different mtime while the first frame waits to be saved.
                fs::write(&files[0], [9]).unwrap();
                fs::File::options()
                    .write(true)
                    .open(&files[0])
                    .unwrap()
                    .set_modified(
                        SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000),
                    )
                    .unwrap();
            }
            std::future::ready(Ok(vec![255, 216, 255, 1]))
        })
        .await
        .unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["lastPath"], paths[2]);
        let db = open(&state).unwrap();
        for i in [0u8, 1] {
            let hash = format!("{:x}", Md5::digest([i]));
            assert!(!cover(&state, &hash).unwrap().exists());
            assert_eq!(item(&db, "test", &hash).unwrap()["hasCover"], false);
        }
    }

    #[tokio::test]
    async fn cover_batch_preserves_order_progress_and_skips_failed_items() {
        let (_root, state, project, paths) = fixture(4);
        let db = open(&state).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_item BEFORE INSERT ON media_item
            WHEN NEW.last_path='root/1.mp4' BEGIN SELECT RAISE(ABORT,'rejected'); END;",
        )
        .unwrap();
        let mut input = vec![
            paths[0].clone(),
            json!("root/missing"),
            json!("../bad"),
            Value::Null,
            paths[1].clone(),
            paths[2].clone(),
            paths[0].clone(),
        ];
        input.resize(100, Value::Null);
        input.push(paths[3].clone());
        let out = ensure_covers(state.clone(), project.clone(), &input)
            .await
            .unwrap();
        assert_eq!(
            out.iter().map(|v| &v["lastPath"]).collect::<Vec<_>>(),
            [&paths[0], &paths[2], &paths[0]]
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM media_item", [], |r| r
                .get::<_, usize>(0))
                .unwrap(),
            2
        );
        db.execute_batch("UPDATE media_item SET position=5,duration=30,position_updated_at='t',cover_position=2;
            CREATE TRIGGER reject_cached BEFORE INSERT ON media_item BEGIN SELECT RAISE(ABORT,'not cached'); END;").unwrap();
        let cached = ensure_covers(state, project, &input).await.unwrap();
        assert_eq!(cached.len(), 3);
        for row in cached {
            assert_eq!(row["position"], 5.);
            assert_eq!(row["duration"], 30.);
            assert_eq!(row["hasCover"], true);
        }
    }

    #[tokio::test]
    async fn cover_batch_keeps_last_alias_for_cached_content() {
        let (root, state, project, paths) = fixture(1);
        fs::copy(root.path().join("0.mp4"), root.path().join("alias.mp4")).unwrap();
        let (record, _) = resolve_item(&state, &project, "root/0.mp4").unwrap();
        let input = [json!("root/alias.mp4"), paths[0].clone()];
        let out = ensure_covers(state.clone(), project, &input).await.unwrap();
        assert_eq!(out[0]["lastPath"], input[0]);
        assert_eq!(out[1], record);
        assert_eq!(
            item(&open(&state).unwrap(), "test", s(&record, "contentMd5")).unwrap(),
            record
        );
    }

    #[tokio::test]
    #[ignore = "requires FFmpeg with lavfi"]
    async fn cover_batch_extracts_frames_around_broken_video() {
        let root = tempfile::tempdir().unwrap();
        let state = State::new(root.path().to_owned());
        let project = json!({"id":"test","folders":[{"alias":"root","rootPath":root.path()}]});
        for color in ["red", "blue"] {
            let status = ffmpeg()
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color={color}:s=160x96:r=10:d=3"),
                    "-c:v",
                    "mpeg4",
                ])
                .arg(root.path().join(format!("{color}.mp4")))
                .status()
                .await
                .unwrap();
            assert!(status.success());
        }
        fs::write(root.path().join("broken.mp4"), b"broken").unwrap();
        let paths = [
            json!("root/red.mp4"),
            json!("root/broken.mp4"),
            json!("root/blue.mp4"),
        ];
        let out = ensure_covers(state.clone(), project, &paths).await.unwrap();
        assert_eq!(out.len(), 2);
        let db = open(&state).unwrap();
        for (record, path) in out.iter().zip([&paths[0], &paths[2]]) {
            assert_eq!(&record["lastPath"], path);
            assert_eq!(record["hasCover"], true);
            let hash = s(record, "contentMd5");
            assert!(valid_cover(
                &fs::read(cover(&state, hash).unwrap()).unwrap()
            ));
            assert_eq!(item(&db, "test", hash).unwrap(), *record);
        }
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM media_item WHERE has_cover=0 AND last_path='root/broken.mp4'",
                [],
                |r| r.get::<_, usize>(0)
            )
            .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn cover_batch_matches_per_file_storage() {
        for count in [8, 100] {
            let (_old_root, old, old_project, paths) = fixture(count);
            let (_new_root, new, project, _) = fixture(count);
            for warm in [false, true] {
                // Reproduce the previous storage path, omitting its per-file task scheduling.
                let start = Instant::now();
                let expected: Vec<_> = paths
                    .iter()
                    .map(|path| {
                        let (record, _) =
                            resolve_item(&old, &old_project, path.as_str().unwrap()).unwrap();
                        item(&open(&old).unwrap(), "test", s(&record, "contentMd5")).unwrap()
                    })
                    .collect();
                let before = start.elapsed();
                let start = Instant::now();
                let result = ensure_covers(new.clone(), project.clone(), &paths)
                    .await
                    .unwrap();
                let after = start.elapsed();
                assert_eq!(result, expected);
                assert_eq!(result.len(), count);
                assert!(result
                    .iter()
                    .zip(&paths)
                    .all(|(v, p)| v["lastPath"] == *p && v["hasCover"] == true));
                eprintln!("covers with existing JPEGs {count} warm={warm} per-file={before:?} batch={after:?}");
            }
        }
    }
}
