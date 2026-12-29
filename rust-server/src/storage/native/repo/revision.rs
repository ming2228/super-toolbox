//! Mirror selection.ts polling only. Commit/discard use the original
//! content-based snapshot and never consume this metadata as authorization.
use super::{fingerprint, git, run};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

pub(super) fn read(root: &str, large: bool) -> Option<Value> {
    let (head, branch, worktree) = if large {
        let poll = git::run("status", &json!([root, "poll", []]).to_string()).ok()?;
        if poll["raw"].as_str()?.contains('\u{fffd}') {
            return None;
        }
        (String::new(), None, poll["digest"].as_str()?.to_owned())
    } else {
        let args = [
            "--no-optional-locks",
            "-C",
            root,
            "status",
            "--porcelain=v2",
            "--branch",
            "--no-ahead-behind",
            "--renames",
            "--ignore-submodules=none",
            "--untracked-files=all",
            "-z",
        ];
        let result = git::run("git", &json!([args, "", false]).to_string()).ok()?;
        if result["code"] != 0 {
            return None;
        }
        status(root, result["stdout"].as_str()?)?
    };
    let refs = run(
        root,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(upstream)%00%(symref)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
            "refs/stash",
        ],
    )?;
    let branches = refs
        .split_inclusive('\n')
        .filter(|line| !line.starts_with("refs/stash\0"))
        .collect::<String>();
    let stash = if branches.len() == refs.len() {
        String::new()
    } else {
        run(root, &["stash", "list", "--format=%H"])?
    };
    Some(
        json!({"refs":fingerprint(&json!([head,branch,branches])),"stash":fingerprint(&json!(stash)),"worktree":worktree}),
    )
}

fn status(root: &str, raw: &str) -> Option<(String, Option<String>, String)> {
    if raw.contains('\u{fffd}') {
        return None;
    }
    let mut records = raw;
    let mut head = None;
    let mut branch = None;
    while records.starts_with("# ") {
        let (line, tail) = records.split_once('\0')?;
        records = tail;
        if let Some(oid) = line.strip_prefix("# branch.oid ") {
            head = Some(if oid == "(initial)" { "" } else { oid });
        }
        if let Some(name) = line.strip_prefix("# branch.head ") {
            branch = Some(name);
        }
    }
    let mut metadata = vec![];
    let mut paths = HashSet::new();
    let mut entries = records.split_terminator('\0');
    while let Some(line) = entries.next() {
        let (name, unstaged) = if let Some(path) = line.strip_prefix("? ") {
            (path, true)
        } else {
            let (kind, rest) = line.split_once(' ')?;
            let (flags, rest) = rest.split_once(' ')?;
            if matches!(flags, "AD" | "RD" | "CD") || !rest.starts_with("N... ") {
                return None;
            }
            let offset = match kind {
                "1" => 5,
                "2" => {
                    entries.next()?;
                    6
                }
                _ => return None,
            };
            let path = rest.splitn(offset + 2, ' ').nth(offset + 1)?;
            (path, !flags.ends_with('.') && !flags.contains('D'))
        };
        // Duplicate paths (staged delete + recreation) require JS Map ordering.
        if !paths.insert(name) || paths.len() > 2000 {
            return None;
        }
        if unstaged {
            metadata.push(stat(root, name.strip_suffix('/').unwrap_or(name))?);
        }
    }
    let branch = branch?;
    Some((
        head?.to_owned(),
        (branch != "(detached)").then(|| branch.to_owned()),
        fingerprint(&json!([records, metadata])),
    ))
}

fn stat(root: &str, name: &str) -> Option<Value> {
    let mut path = Path::new(root).to_owned();
    let mut parts = name.split('/').peekable();
    while let Some(part) = parts.next() {
        if matches!(part, "" | "." | "..")
            || part.eq_ignore_ascii_case(".git")
            || part.contains(['\\', ':'])
        {
            return None;
        }
        path.push(part);
        let info = git::run("lstat", &json!([path]).to_string()).ok()?;
        if info.is_null() {
            return Some(Value::Null);
        }
        if info.get("code").is_some() {
            return None;
        }
        if parts.peek().is_none() {
            return Some(json!([info["size"], info["mtime"], info["executable"]]));
        }
        if info["dir"] != true || info["link"] != false {
            return None;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    const HEADER: &str = "# branch.oid (initial)\0# branch.head main\0";

    #[test]
    fn empty_poll_and_rename_match_script_tokens() {
        let (head, branch, worktree) = status(".", HEADER).unwrap();
        assert!(head.is_empty());
        assert_eq!(branch.as_deref(), Some("main"));
        assert_eq!(
            worktree,
            "46a5f7b246f61241fbb52b8e9399a9a135ea263a46984fa19237093faf0366a9"
        );
        let rename = "2 R. N... 100644 100644 100644 a b R100 new name\0? old name\0";
        assert_eq!(
            status(".", &format!("{HEADER}{rename}")).unwrap().2,
            fingerprint(&json!([rename, []]))
        );
    }

    #[test]
    fn ambiguous_and_unsafe_records_defer() {
        for record in [
            "1 AD N... 000000 100644 000000 a b staged\0",
            "? ../name\0",
            "? .git/config\0",
            "1 M. S... 160000 160000 160000 a b sub\0",
            "u UU N... a b c d e f g path\0",
            "? bad\u{fffd}\0",
        ] {
            assert!(status(".", &format!("{HEADER}{record}")).is_none());
        }
    }
}
