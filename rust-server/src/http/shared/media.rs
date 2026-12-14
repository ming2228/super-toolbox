use super::*;
use md5::{Digest, Md5};
use rusqlite::{params, Connection, OptionalExtension};
use std::process::Stdio;
use tokio::process::Command;
fn ffmpeg() -> Command {
    let executable = std::env::var_os("NODE_TOOLS_FFMPEG")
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
    let mut cmd = Command::new(executable);
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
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
fn resolve_item(state: &State, p: &Value, path: &str) -> Res<(Value, PathBuf)> {
    let path = path.trim_start_matches('/');
    let abs = resolve(p, path)?;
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
    let db = open(state)?;
    let project = s(p, "id");
    let cached = db
        .query_row(
            "SELECT * FROM media_item WHERE project_id=? AND last_path=? AND size=? AND mtime_ms=?",
            params![project, path, meta.len(), stamp],
            row,
        )
        .optional()
        .map_err(err)?;
    if let Some(record) = cached {
        return Ok((record, abs));
    }
    let mut hash = Md5::new();
    std::io::copy(&mut fs::File::open(&abs).map_err(err)?, &mut hash).map_err(err)?;
    let hash = format!("{:x}", hash.finalize());
    let now = iso(SystemTime::now());
    db.execute("INSERT INTO media_item(project_id,content_md5,last_path,size,mtime_ms,created_at,updated_at,has_cover) VALUES(?1,?2,?3,?4,?5,?6,?6,?7) ON CONFLICT(project_id,content_md5) DO UPDATE SET last_path=excluded.last_path,size=excluded.size,mtime_ms=excluded.mtime_ms,updated_at=excluded.updated_at,has_cover=excluded.has_cover",params![project,hash,path,meta.len(),stamp,now,cover(state,&hash)?.is_file()]).map_err(err)?;
    Ok((item(&db, project, &hash)?, abs))
}
fn save_cover(state: &State, p: &str, hash: &str, bytes: &[u8], pos: Option<f64>) -> Res<()> {
    let path = cover(state, hash)?;
    if bytes.len() > 2097152 || !bytes.starts_with(&[255, 216, 255]) {
        return Err("仅支持 2 MiB 内的 JPEG 封面".into());
    }
    let db = open(state)?;
    item(&db, p, hash)?;
    let dir = path.parent().unwrap();
    fs::create_dir_all(dir).map_err(err)?;
    let mut temp = NamedTempFile::new_in(dir).map_err(err)?;
    temp.write_all(bytes).map_err(err)?;
    temp.persist(path).map_err(err)?;
    db.execute("UPDATE media_item SET has_cover=1,cover_position=COALESCE(?,cover_position),updated_at=? WHERE project_id=? AND content_md5=?",params![pos,iso(SystemTime::now()),p,hash]).map_err(err)?;
    Ok(())
}
async fn extract(state: &State, project: &str, hash: &str, path: &Path, pos: f64) -> Res<()> {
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
    save_cover(state, project, hash, &output.stdout, Some(pos))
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
    let paths = if op == "ensure-covers" {
        b["paths"].as_array().ok_or("缺少路径")?.clone()
    } else {
        vec![b["path"].clone()]
    };
    let mut out = vec![];
    for value in paths.into_iter().take(100) {
        let st = state.clone();
        let proj = p.clone();
        let result = tokio::task::spawn_blocking(move || {
            resolve_item(&st, &proj, value.as_str().unwrap_or(""))
        })
        .await
        .map_err(err)?;
        if op == "ensure-covers" && result.is_err() {
            continue;
        }
        let (record, abs) = result?;
        let hash = s(&record, "contentMd5");
        if op == "resolve" {
            return Ok(ok(record));
        }
        if op == "ensure-covers" {
            if record["hasCover"] == true || extract(&state, project, hash, &abs, 1.).await.is_ok()
            {
                out.push(item(&open(&state)?, project, hash)?)
            }
            continue;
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
        return Ok(ok(result));
    }
    Ok(ok(json!(out)))
}
