use super::*;
pub(super) struct Job {
    started: Instant,
    project: Option<Value>,
    file: Option<NamedTempFile>,
    view: Value,
}
fn add(
    zip: &mut zip::ZipWriter<fs::File>,
    path: &Path,
    key: &str,
    n: &mut usize,
    depth: usize,
) -> Res<()> {
    if *n >= 10000 || depth > 20 {
        return Err("压缩目录过大".into());
    }
    *n += 1;
    if path.is_file() {
        zip.start_file(
            key,
            zip::write::SimpleFileOptions::default().large_file(true),
        )
        .map_err(err)?;
        std::io::copy(&mut fs::File::open(path).map_err(err)?, zip).map_err(err)?;
    } else {
        zip.add_directory(format!("{key}/"), zip::write::SimpleFileOptions::default())
            .map_err(err)?;
        for v in entries(path)? {
            let name = s(&v, "name");
            add(
                zip,
                &child(path, name)?,
                &format!("{key}/{name}"),
                n,
                depth + 1,
            )?
        }
    }
    Ok(())
}
pub(super) fn create(
    state: State,
    p: Option<Value>,
    dir: PathBuf,
    items: Option<&Value>,
) -> Res<Response> {
    if !dir.is_dir() {
        return Err("请选择目录".into());
    }
    let mut paths = vec![];
    let name = dir
        .file_name()
        .and_then(|x| x.to_str())
        .unwrap_or("archive");
    if let Some(list) = items {
        for item in list.as_array().ok_or("无效选择")? {
            let n = item.as_str().ok_or("无效选择")?;
            paths.push((child(&dir, n)?, n.to_owned()))
        }
    } else {
        paths.push((dir.clone(), name.to_owned()))
    }
    if paths.is_empty() {
        return Err("请选择文件或目录".into());
    }
    let id = id();
    let view = json!({"jobId":id,"filename":format!("{name}.zip"),"status":"running","progress":{"filesDone":0,"bytesWritten":0}});
    {
        let mut map = state.archives.lock().map_err(err)?;
        map.retain(|_, v| v.started.elapsed().as_secs() < 1800);
        if map.len() >= 16
            || map
                .values()
                .filter(|v| v.view["status"] == "running")
                .count()
                >= 2
        {
            return Err("压缩任务过多".into());
        }
        map.insert(
            id.clone(),
            Job {
                started: Instant::now(),
                project: p,
                file: None,
                view: view.clone(),
            },
        );
    }
    tokio::task::spawn_blocking(move || {
        let work = || -> Res<(NamedTempFile, usize, u64)> {
            let temp = NamedTempFile::new().map_err(err)?;
            let mut zip = zip::ZipWriter::new(temp.reopen().map_err(err)?);
            let mut count = 0;
            for (path, name) in paths {
                add(&mut zip, &path, &name, &mut count, 0)?
            }
            let bytes = zip.finish().map_err(err)?.metadata().map_err(err)?.len();
            Ok((temp, count, bytes))
        };
        let result = work();
        if let Some(job) = state.archives.lock().unwrap().get_mut(&id) {
            match result {
                Ok((file, n, len)) => {
                    job.file = Some(file);
                    job.view["status"] = json!("ready");
                    job.view["progress"] = json!({"filesDone":n,"bytesWritten":len});
                }
                Err(e) => {
                    job.view["status"] = json!("error");
                    job.view["error"] = json!(e);
                }
            }
        }
    });
    Ok(ok(view))
}
pub(super) async fn handle(
    state: State,
    path: &[&str],
    req: Request,
    post: bool,
    admin: bool,
) -> Res<Response> {
    if post {
        let b = body(req).await?;
        let p = state.project(s(&b, "project"))?;
        let dir = resolve(&p, s(&b, "path"))?;
        return create(state, Some(p), dir, b.get("items"));
    }
    let (file, name) = {
        let map = state.archives.lock().map_err(err)?;
        let j = map
            .get(*path.get(1).ok_or("缺少任务 ID")?)
            .ok_or("任务不存在")?;
        if let Some(p) = &j.project {
            if state.project(s(p, "id"))? != *p {
                return Err("项目已变更".into());
            }
        } else if !admin {
            return Err("仅限本机".into());
        }
        if path.get(2) != Some(&"file") {
            return Ok(ok(j.view.clone()));
        }
        (
            j.file.as_ref().ok_or("压缩尚未完成")?.path().to_owned(),
            s(&j.view, "filename").to_owned(),
        )
    };
    let mut response = serve(file, req, true).await?;
    response.headers_mut().insert(
        "content-disposition",
        format!(
            "attachment; filename*=UTF-8''{}",
            percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC)
        )
        .parse()
        .map_err(err)?,
    );
    response
        .headers_mut()
        .insert("content-type", "application/zip".parse().unwrap());
    Ok(response)
}
