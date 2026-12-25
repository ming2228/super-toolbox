use super::Error;
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::{cell::RefCell, collections::HashSet, fmt::Write};

thread_local! {
    static LISTING: RefCell<Option<String>> = const { RefCell::new(None) };
}

pub(super) fn take_listing() -> Option<String> {
    LISTING.with(|slot| slot.take())
}

const INVALID: &str = "Git 工作区状态不完整或无法识别";
const SCOPE_LIMIT: usize = 4 * 1024 * 1024;

struct Record<'a> {
    text: &'a str,
    path: &'a str,
    source: Option<&'a str>,
    staged: bool,
}

// A rename's second NUL-delimited field is a literal filename, even if it
// looks like a header or a new record. Keep the original bytes for forwarding.
fn record<'a>(input: &mut &'a str) -> Result<Record<'a>, Error> {
    let start = *input;
    let (line, rest) = start.split_once('\0').ok_or(INVALID)?;
    *input = rest;
    let (kind, body) = line.split_once(' ').ok_or(INVALID)?;
    let path = match kind {
        "?" => body,
        "1" => line.splitn(9, ' ').nth(8).ok_or(INVALID)?,
        "2" => line.splitn(10, ' ').nth(9).ok_or(INVALID)?,
        "u" => line.splitn(11, ' ').nth(10).ok_or(INVALID)?,
        _ => return Err(INVALID.into()),
    };
    if path.is_empty() || (kind != "?" && body.as_bytes().get(2) != Some(&b' ')) {
        return Err(INVALID.into());
    }
    let source = if kind == "2" {
        let (name, rest) = rest.split_once('\0').ok_or(INVALID)?;
        if name.is_empty() {
            return Err(INVALID.into());
        }
        *input = rest;
        Some(name)
    } else {
        None
    };
    Ok(Record {
        text: &start[..start.len() - input.len()],
        path,
        source,
        staged: kind == "u" || (kind != "?" && !body.starts_with('.')),
    })
}

fn scope(headers: &str, records: &str, paths: &Value) -> Result<String, Error> {
    let mut selected = HashSet::new();
    for path in paths.as_array().ok_or("无效路径列表")? {
        selected.insert(path.as_str().ok_or("无效路径")?.trim_end_matches('/'));
    }
    // A selected rename also operates on the source. Include any overlaps
    // with either name, regardless of where they occur in the output.
    if records.starts_with("2 ") || records.contains("\x002 ") {
        let mut rest = records;
        while !rest.is_empty() {
            let item = record(&mut rest)?;
            if let Some(source) = item.source {
                if selected.contains(item.path) || selected.contains(source) {
                    selected.extend([item.path, source]);
                }
            }
        }
    }
    let mut parents = HashSet::new();
    for path in &selected {
        for (i, _) in path.match_indices('/') {
            parents.insert(&path[..i]);
        }
    }
    let overlaps = |path: &str| {
        let path = path.trim_end_matches('/');
        selected.contains(path)
            || parents.contains(path)
            || path
                .match_indices('/')
                .any(|(i, _)| selected.contains(&path[..i]))
    };
    let mut raw = headers.to_owned();
    let mut rest = records;
    while !rest.is_empty() {
        let item = record(&mut rest)?;
        if item.staged || overlaps(item.path) || item.source.is_some_and(overlaps) {
            if raw.len() + item.text.len() > SCOPE_LIMIT {
                return Err("工作区过大，所选文件和暂存区状态超过 4 MiB，请分批处理".into());
            }
            raw.push_str(item.text);
        }
    }
    Ok(raw)
}

pub(super) fn response(out: Vec<u8>, request: &Value) -> Result<Value, Error> {
    let full = String::from_utf8(out).map_err(|_| "文件路径编码无法安全识别")?;
    if !full.ends_with('\0') {
        return Err(INVALID.into());
    }
    let mut records = full.as_str();
    let mut oid = false;
    let mut head = false;
    while records.starts_with("# ") {
        let (line, rest) = records.split_once('\0').ok_or(INVALID)?;
        oid |= line.starts_with("# branch.oid ");
        head |= line.starts_with("# branch.head ");
        records = rest;
    }
    let headers = &full[..full.len() - records.len()];
    if !oid || !head || headers.len() > SCOPE_LIMIT {
        return Err(INVALID.into());
    }
    let mut hash = String::with_capacity(64);
    for byte in digest(&SHA256, full.as_bytes()).as_ref() {
        write!(hash, "{byte:02x}")?;
    }
    let mut large = false;
    let raw = match request[1].as_str() {
        Some("browse") => {
            take_listing();
            let mut count = 0;
            while !records.is_empty() {
                record(&mut records)?;
                count += 1;
            }
            large = full.len() > 512 * 1024 || count > 2000;
            if large {
                LISTING.with(|slot| slot.replace(Some(full)));
                String::new()
            } else {
                full
            }
        }
        Some("poll") => headers.to_owned(),
        Some("scope") => scope(headers, records, &request[2])?,
        _ => return Err("无效 Git 状态查询模式".into()),
    };
    Ok(json!({"raw":raw,"digest":hash,"large":large}))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: &str = "# branch.oid (initial)\0# branch.head main\0";
    const RENAME: &str = "2 R. N... 100644 100644 100644 a b R100 new name\0# old\nname\0";

    #[test]
    fn browse_counts_renames_once_and_transfers_large_results_once() {
        let args = json!(["/", "browse"]);
        let small = format!("{HEAD}{RENAME}{}", "? file\0".repeat(1999));
        let result = response(small.as_bytes().to_vec(), &args).unwrap();
        assert_eq!(result["large"], false);
        assert_eq!(result["raw"], small);
        assert!(take_listing().is_none());
        let poll_args = json!(["/", "poll"]);
        let clean = response(HEAD.as_bytes().to_vec(), &poll_args).unwrap();
        for full in [
            format!("{small}? extra\0"),
            format!("{HEAD}? {}\0", "a".repeat(512 * 1024)),
        ] {
            let result = response(full.as_bytes().to_vec(), &args).unwrap();
            assert_eq!(result["large"], true);
            assert_eq!(result["raw"], "");
            let poll = response(full.as_bytes().to_vec(), &poll_args).unwrap();
            assert_eq!(poll["raw"], HEAD);
            assert_eq!(poll["digest"], result["digest"]);
            assert_ne!(poll["digest"], clean["digest"]);
            assert_eq!(take_listing(), Some(full));
            assert!(take_listing().is_none());
        }
    }

    #[test]
    fn scope_keeps_index_conflicts_and_overlapping_paths() {
        let kept = format!("{HEAD}{RENAME}1 M. N... 1 1 1 a b staged\0u UU N... 1 1 1 1 a b c conflict\0? # old\nname/child\0? parent\0? dir/file\0");
        let full = format!("{kept}? directory/file\x001 .M N... 1 1 1 a b other\0");
        let args = json!(["/", "scope", ["new name", "parent/file", "dir"]]);
        let result = response(full.into_bytes(), &args).unwrap();
        assert_eq!(result["raw"], kept);
        let other = response(kept.into_bytes(), &args).unwrap();
        assert_ne!(result["digest"], other["digest"]);
    }

    #[test]
    fn rejects_invalid_or_oversized_scope() {
        let args = json!(["/", "scope", ["file"]]);
        assert!(response(Vec::new(), &args).is_err());
        for invalid in ["? file", "2 R. N... 1 1 1 a b R100 file\0"] {
            let raw = format!("{HEAD}{invalid}");
            assert!(response(raw.into_bytes(), &args).is_err());
        }
        assert!(response(vec![0xff, 0], &args).is_err());
        let full = format!("{HEAD}? file/{}\0", "x".repeat(SCOPE_LIMIT));
        assert!(response(full.into_bytes(), &args).is_err());
    }
}
