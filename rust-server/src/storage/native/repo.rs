//! Read-only Git commands use the same pinned program, environment, timeout
//! and output bounds as the script host. Never defer after a database write.
mod history;
mod revision;

use super::{error, success, trim};
use crate::storage::git;
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::digest::{digest, SHA256};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::Path;

type Response = Option<Result<Value, String>>;

pub(super) fn dispatch(db: &Connection, input: &Value) -> Response {
    if input.get("op").is_some()
        || input["gitReady"] == true
        || git::SESSION.try_with(|_| ()).is_err()
    {
        return None;
    }
    let path = input["path"].as_str()?;
    let path = path.strip_suffix('/').unwrap_or(path);
    if input["method"] == "POST" && path == "git/repos" {
        return register(db, &input["body"]);
    }
    if input["method"] != "GET" {
        return None;
    }
    let (id, route) = path.strip_prefix("git/repos/")?.split_once('/')?;
    uuid::Uuid::parse_str(id).ok()?;
    let root: String = db
        .query_row("SELECT path FROM git_repo WHERE id=?", [id], |r| r.get(0))
        .ok()?;
    let query = &input["query"];
    // A different worktree needs the full common-dir and submodule checks.
    if !Path::new(&root).is_absolute()
        || (!query["worktree"].is_null() && query["worktree"] != root)
    {
        return None;
    }
    let data = match route {
        "branches" => branches(&root)?,
        "changes" => changes(
            &run(
                &root,
                &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            )?,
            false,
        )?,
        "revision" => revision::read(&root, query["large"] == "1")?,
        "log" => history::read(&root, query)?,
        "overview" => return overview(db, id, &root),
        _ => {
            let hash = route.strip_prefix("commits/")?.strip_suffix("/files")?;
            if !(7..=64).contains(&hash.len()) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            changes(
                &run(
                    &root,
                    &[
                        "diff-tree",
                        "--root",
                        "-m",
                        "--first-parent",
                        "--diff-merges=first-parent",
                        "--no-commit-id",
                        "--name-status",
                        "-z",
                        "-r",
                        "-M",
                        hash,
                    ],
                )?,
                true,
            )?
        }
    };
    Some(Ok(success(data)))
}

fn command(root: &str, args: &[&str]) -> Option<Value> {
    let argv: Vec<_> = ["-C", root]
        .into_iter()
        .chain(args.iter().copied())
        .collect();
    git::run("git", &json!([argv, "", false]).to_string()).ok()
}

fn run(root: &str, args: &[&str]) -> Option<String> {
    let mut result = command(root, args)?;
    if result["code"] != 0 {
        return None;
    }
    match result["stdout"].take() {
        Value::String(out) => Some(out),
        _ => None,
    }
}

// storage/git.js passes JSON.stringify([base64(JSON.stringify(value))])
// to host.crypto. Keep stored remote digests and revision tokens compatible.
fn fingerprint(value: &Value) -> String {
    let bytes = STANDARD.encode(value.to_string());
    let encoded = format!(r#"["{bytes}"]"#);
    digest(&SHA256, encoded.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn remote_digest(root: &str) -> Option<String> {
    let result = command(
        root,
        &[
            "config",
            "--local",
            "-z",
            "--get-regexp",
            "^remote[.].*[.](url|pushurl)$",
        ],
    )?;
    match result["code"].as_i64()? {
        1 => Some(String::new()),
        0 => remote_hash(result["stdout"].as_str()?),
        _ => None,
    }
}

fn remote_hash(text: &str) -> Option<String> {
    let mut entries = vec![];
    for row in text.split('\0').filter(|r| !r.is_empty()) {
        let (key, url) = row.split_once('\n')?;
        let mut address = url.to_owned();
        if let Some((scheme, rest)) = url.split_once("://") {
            if !scheme.is_empty() && scheme.bytes().all(|b| b.is_ascii_alphabetic()) {
                if let Some(at) = rest.split('/').next()?.rfind('@') {
                    address = format!("{scheme}://{}", &rest[at + 1..]);
                }
            }
        }
        let stripped = address.split(['?', '#']).next()?;
        entries.push([key.to_owned(), stripped.to_owned()]);
    }
    // Array.sort compares comma-joined strings in UTF-16 order.
    entries.sort_by_cached_key(|pair| pair.join(",").encode_utf16().collect::<Vec<_>>());
    Some(fingerprint(&json!(entries)))
}

fn register(db: &Connection, body: &Value) -> Response {
    let path = body["path"].as_str()?;
    if !Path::new(path).is_absolute() || path.starts_with("//") || path.starts_with(r"\\") {
        return None;
    }
    let resolved = git::run("resolve", &json!([path]).to_string()).ok()?;
    let path = resolved.as_str()?;
    if !Path::new(path).is_dir() {
        return None;
    }
    let top = run(path, &["rev-parse", "--show-toplevel"])?;
    if !Path::new(trim(&top)).is_absolute() {
        return None;
    }
    let canonical = Path::new(trim(&top)).canonicalize().ok()?;
    let root = canonical.to_str()?;
    if root.starts_with(r"\\?\UNC\") {
        return None;
    }
    let name = if body["name"].is_null() {
        ""
    } else {
        trim(body["name"].as_str()?)
    };
    let name = if name.is_empty() {
        canonical.file_name()?.to_str()?
    } else {
        name
    };
    let exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM git_repo WHERE path=?)",
            [root],
            |r| r.get(0),
        )
        .ok()?;
    if exists {
        return Some(Ok(error(400, "该仓库已登记")));
    }
    let digest = remote_digest(root)?;
    let id = uuid::Uuid::new_v4().to_string();
    let sql = "INSERT INTO git_repo (id,update_at,name,path,remote_digest)
               VALUES (?,unixepoch(),?,?,?) RETURNING id,name,path,update_at";
    Some(
        db.query_row(sql, params![id, name, root, digest], super::repo)
            .map(success)
            .map_err(|e| e.to_string()),
    )
}

fn overview(db: &Connection, id: &str, root: &str) -> Response {
    let list = run(root, &["worktree", "list", "--porcelain"])?;
    let mut lines = list.lines().filter(|s| !s.is_empty());
    if lines.next()?.strip_prefix("worktree ")? != root || !lines.next()?.starts_with("HEAD ") {
        return None;
    }
    let branch = match lines.next()? {
        "detached" => None,
        line => Some(line.strip_prefix("branch refs/heads/")?),
    };
    if lines.next().is_some() {
        return None;
    }
    let head = run(root, &["rev-parse", "--short", "HEAD"])?;
    let digest = remote_digest(root)?;
    let data = json!({"degraded":false,"worktrees":[{"path":root,"branch":branch,"detached":branch.is_none(),"shortHash":trim(&head)}]});
    Some(
        db.execute(
            "UPDATE git_repo SET remote_digest=? WHERE id=? AND path=? AND remote_digest IS NOT ?",
            params![digest, id, root, digest],
        )
        .map(|_| success(data))
        .map_err(|e| e.to_string()),
    )
}

fn branches(root: &str) -> Option<Value> {
    let current = run(root, &["branch", "--show-current"])?;
    let current = trim(&current);
    let names = run(
        root,
        &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
    )?;
    let branches = names
        .split('\n')
        .map(trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    let dir = run(root, &["rev-parse", "--absolute-git-dir"])?;
    let dir = Path::new(dir.strip_suffix('\n')?.trim_end_matches('\r'));
    if !dir.is_absolute() || !dir.is_dir() {
        return None;
    }
    for marker in ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"] {
        if dir.join(marker).try_exists().ok()? {
            return None;
        }
    }
    let head = run(root, &["rev-parse", "--verify", "HEAD"])?;
    Some(
        json!({"current":(!current.is_empty()).then_some(current),"detached":current.is_empty(),"branches":branches,"head":trim(&head)}),
    )
}

fn changes(raw: &str, commit: bool) -> Option<Value> {
    let mut parts = raw.split_terminator('\0');
    let mut rows = vec![];
    while let Some(entry) = parts.next() {
        if commit {
            let path = parts.next()?;
            let code = entry.get(..1)?;
            if matches!(code, "R" | "C") {
                rows.push(json!({"status":"R","oldPath":path,"path":parts.next()?}));
            } else if matches!(code, "A" | "M" | "D" | "T") {
                rows.push(json!({"status":code,"path":path}));
            }
        } else {
            let flags = entry.get(..2)?;
            let path = entry.get(3..)?;
            if flags.starts_with(['R', 'C']) {
                rows.push(json!({"path":path,"status":"R","oldPath":parts.next()?}));
                continue;
            }
            let status = if flags.contains(['?', 'A']) {
                "A"
            } else if flags.contains('D') {
                "D"
            } else {
                "M"
            };
            rows.push(json!({"path":path,"status":status}));
        }
    }
    Some(Value::Array(rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_identity_matches_host_encoding_without_credentials() {
        let expected = "8703f92ab7313f29e10ee6f3e5d2c28682ac9a2c822265b8c0fd4ef9cf08bef7";
        for url in [
            "https://example.com/a",
            "https://user@example.com/a?q=1#tip",
        ] {
            assert_eq!(
                remote_hash(&format!("remote.origin.url\n{url}\0")).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn rename_order_differs_between_worktree_and_commit() {
        let files = json!([{"status":"R","oldPath":"old\nname","path":"新 文件"},{"status":"A","path":"? x"},{"status":"D","path":"d"}]);
        assert_eq!(
            changes("R  新 文件\0old\nname\0?? ? x\0 D d\0", false),
            Some(files.clone())
        );
        assert_eq!(
            changes("R095\0old\nname\0新 文件\0A\0? x\0D\0d\0", true),
            Some(files)
        );
        assert_eq!(changes("", false), Some(json!([])));
        assert!(changes("R  missing source\0", false).is_none());
    }
}
