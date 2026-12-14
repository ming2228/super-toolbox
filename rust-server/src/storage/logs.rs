use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
type Error = Box<dyn std::error::Error>;
fn log_file(p: &Path) -> bool {
    p.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("txt") || s.eq_ignore_ascii_case("log"))
}
fn timestamp(c: &regex::Captures<'_>) -> Option<i64> {
    let date = time::Date::from_calendar_date(
        c[1].parse().ok()?,
        time::Month::try_from(c[2].parse::<u8>().ok()?).ok()?,
        c[3].parse().ok()?,
    )
    .ok()?;
    let number = |i| c.get(i).map_or(Some(0), |m| m.as_str().parse::<u8>().ok());
    let ms = c
        .get(7)
        .map(|s| {
            format!("{:0<3}", s.as_str())[..3]
                .parse::<u16>()
                .unwrap_or(0)
        })
        .unwrap_or(0);
    Some(
        date.with_hms_milli(number(4)?, number(5)?, number(6)?, ms)
            .ok()?
            .assume_utc()
            .unix_timestamp()
            * 1000
            + i64::from(ms),
    )
}
fn check(root: &Path, path: &Path) -> Result<(), Error> {
    if !path.starts_with(root) || path.canonicalize()? != path {
        return Err("日志路径已变更或不在授权目录".into());
    }
    Ok(())
}
fn scan(job: Value) -> Result<Value, Error> {
    let root = PathBuf::from(job["root"].as_str().ok_or("未授权")?);
    let arg = job["path"].as_str().unwrap_or("");
    if Path::new(arg).is_absolute() || arg.split(['/', '\\']).any(|s| s == "..") {
        return Err("日志路径无效".into());
    }
    check(&root, &root)?;
    let scope = root.join(arg).canonicalize()?;
    check(&root, &scope)?;
    let op = job["operation"].as_str().ok_or("缺少操作")?;
    let opts = &job["options"];
    let limit = opts["limit"].as_u64().unwrap_or(25).min(100) as usize;
    let mut dirs = vec![];
    let mut files = Vec::new();
    if scope.is_dir() && op != "readLines" {
        dirs.push(scope);
    } else if scope.is_file() && log_file(&scope) {
        files.push(scope);
    } else {
        return Err("请选择日志文件或目录".into());
    }
    let started = Instant::now();
    let mut visited = 0;
    while let Some(dir) = dirs.pop() {
        visited += 1;
        if visited > 2000 {
            return Err("日志目录过多".into());
        }
        check(&root, &dir)?;
        let mut entries = fs::read_dir(&dir)?
            .take(20001)
            .collect::<Result<Vec<_>, _>>()?;
        if entries.len() > 20000 {
            return Err("目录过大".into());
        }
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let ty = entry.file_type()?;
            if ty.is_dir() && entry.file_name() != ".cache" {
                dirs.push(entry.path());
            }
            if ty.is_file() && log_file(&entry.path()) {
                files.push(entry.path());
            }
            if files.len() > 10000 {
                return Err("日志文件过多".into());
            }
        }
        if op == "listFiles" && files.len() > limit {
            break;
        }
    }
    let relative = |p: &Path| {
        p.strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/")
    };
    if op == "listFiles" {
        return Ok(
            json!({"files":files.iter().take(limit).map(|p|relative(p)).collect::<Vec<_>>(),"hasMore":files.len()>limit}),
        );
    }
    let pattern = opts["query"].as_str().unwrap_or("");
    let query = if opts["regex"] == true {
        pattern.into()
    } else {
        regex::escape(pattern)
    };
    let pattern = RegexBuilder::new(&query)
        .case_insensitive(opts["caseSensitive"] != true)
        .size_limit(1024 * 1024)
        .build()
        .map_err(|_| "正则表达式无效或过大")?;
    let times =
        Regex::new(r"(\d{4})[-/](\d\d)[-/](\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(?:[.,](\d+))?)?)?")?;
    let mut matches: Vec<Value> = vec![];
    let mut scanned = 0u64;
    let mut long = 0;
    for file in files {
        check(&root, &file)?;
        let mut options = fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let handle = options.read(true).open(&file)?;
        if !handle.metadata()?.is_file() {
            return Err("只支持普通日志文件".into());
        }
        let name = relative(&file);
        let mut reader = BufReader::new(handle);
        let mut line = 0u64;
        let mut buf = Vec::new();
        loop {
            if started.elapsed() > Duration::from_secs(15) {
                return Err("日志检索超时，请缩小范围".into());
            }
            buf.clear();
            const CAP: usize = 1024 * 1024;
            if reader
                .by_ref()
                .take((CAP + 1) as u64)
                .read_until(b'\n', &mut buf)?
                == 0
            {
                break;
            }
            if buf.last() == Some(&b'\n') {
                buf.pop();
            } else if buf.len() > CAP {
                reader.skip_until(b'\n')?;
            }
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            let truncated = buf.len() > CAP;
            if truncated {
                long += 1;
                buf.truncate(CAP);
            }
            line += 1;
            scanned += 1;
            let text = String::from_utf8_lossy(&buf);
            let snippet = |offset: usize| {
                text[text.floor_char_boundary(offset.saturating_sub(160))..]
                    .chars()
                    .take(600)
                    .collect::<String>()
            };
            if op == "readLines" {
                if line < opts["startLine"].as_u64().unwrap_or(1) {
                    continue;
                }
                matches.push(json!({"line":line,"text":text.chars().take(2400).collect::<String>(),"truncated":truncated||text.chars().count()>2400}));
                if matches.len() as u64 >= opts["lineCount"].as_u64().unwrap_or(15) {
                    break;
                }
            } else if op == "search" {
                if let Some(m) = pattern.find(&text) {
                    if matches.len() >= limit {
                        return Ok(
                            json!({"matches":matches,"hasMore":true,"scannedLines":scanned,"longLines":long}),
                        );
                    }
                    matches.push(json!({"line":line,"file":name,"text":snippet(m.start())}));
                }
            } else if op == "locate" {
                let center = opts["center"].as_i64();
                let best = times
                    .captures_iter(&text)
                    .filter_map(|c| {
                        if center.is_some() && c.get(4).is_none() {
                            return None;
                        }
                        let ms = timestamp(&c)?;
                        if ms < opts["start"].as_i64()? || ms > opts["end"].as_i64()? {
                            return None;
                        }
                        Some((center.map_or(0, |v| ms.abs_diff(v)), c.get(0)?))
                    })
                    .min_by_key(|v| v.0);
                if let Some((distance, m)) = best {
                    matches.push(json!({"line":line,"file":name,"text":snippet(m.start()),"timestamp":m.as_str(),"distanceMs":distance}));
                    matches.sort_by_key(|m| m["distanceMs"].as_u64());
                    matches.truncate(10);
                }
            }
        }
        if op == "readLines" {
            return Ok(json!({"file":name,"lines":matches}));
        }
    }
    Ok(json!({"matches":matches,"hasMore":false,"scannedLines":scanned,"longLines":long}))
}
pub fn run(raw: &str) -> Result<Value, String> {
    let job: Value = serde_json::from_str(raw).map_err(|_| "日志参数错误")?;
    scan(job).map_err(|e| {
        if e.is::<std::io::Error>() {
            "日志文件不可读或已移动".to_string()
        } else {
            e.to_string()
        }
    })
}
