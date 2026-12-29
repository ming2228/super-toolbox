use super::{run, trim};
use serde_json::{json, Value};
use std::collections::HashSet;

const PAGE: usize = 200;

pub(super) fn read(root: &str, q: &Value) -> Option<Value> {
    let skip = match q.get("skip") {
        None => 0,
        Some(n) => n.as_str()?.parse::<u32>().ok()?,
    };
    let offset = format!("--skip={skip}");
    let count = (PAGE + 1).to_string();
    let mut args = vec![
        "log",
        "--topo-order",
        "-n",
        &count,
        &offset,
        "--date=iso-strict",
        "--pretty=format:%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1f%b%x1e",
    ];
    let filter;
    if let Some(search) = q.get("search") {
        let search = trim(search.as_str()?);
        if !search.is_empty() {
            let flag = if q["author"] == "1" {
                "--author"
            } else {
                "--grep"
            };
            filter = format!("{flag}={search}");
            args.extend(["--fixed-strings", "-i", &filter]);
        }
    }
    args.push(if q["all"] == "1" { "--all" } else { "HEAD" });
    let text = run(root, &args)?;
    let mut page = parse(&text)?;
    if !trim(&text).is_empty() && q["skipPushState"] != "1" {
        annotate(root, &mut page)?;
    }
    Some(page)
}

// Same lane allocation as shared/gitGraph.ts, restarted for each page.
fn slot<'a>(columns: &mut Vec<Option<&'a str>>, hash: &'a str) -> usize {
    if let Some(free) = columns.iter().position(Option::is_none) {
        columns[free] = Some(hash);
        free
    } else {
        columns.push(Some(hash));
        columns.len() - 1
    }
}

fn parse(text: &str) -> Option<Value> {
    let mut columns: Vec<Option<&str>> = vec![];
    let mut commits = vec![];
    let mut more = false;
    for record in text.split('\x1e').map(trim).filter(|s| !s.is_empty()) {
        if commits.len() == PAGE {
            more = true;
            break;
        }
        let mut fields = record.split('\x1f');
        let hash = fields.next()?;
        let parents = fields
            .next()?
            .split(' ')
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let author = fields.next()?;
        let date = fields.next()?;
        let refs = fields
            .next()?
            .split(", ")
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let subject = trim(fields.next()?);
        let body = trim(fields.next()?);
        if fields.next().is_some() || hash.is_empty() || parents.len() > 256 {
            return None;
        }
        let incoming = columns.iter().position(|c| *c == Some(hash));
        let through = columns
            .iter()
            .enumerate()
            .filter_map(|(i, col)| (col.is_some() && Some(i) != incoming).then_some(i))
            .collect::<Vec<_>>();
        let lane = incoming.unwrap_or_else(|| slot(&mut columns, hash));
        columns[lane] = None;
        let mut lanes = vec![];
        for (index, &parent) in parents.iter().enumerate() {
            let pos = columns
                .iter()
                .position(|c| *c == Some(parent))
                .unwrap_or_else(|| {
                    if index == 0 {
                        columns[lane] = Some(parent);
                        lane
                    } else {
                        slot(&mut columns, parent)
                    }
                });
            lanes.push(pos);
        }
        commits.push(json!({"hash":hash,"parents":parents,"author":author,"date":date,"refs":refs,"subject":subject,"body":body,"lane":lane,"parentLanes":lanes,"incoming":incoming.is_some(),"through":through}));
    }
    Some(json!({"commits":commits,"hasMore":more}))
}

fn annotate(root: &str, page: &mut Value) -> Option<()> {
    let refs = run(
        root,
        &[
            "for-each-ref",
            "--format=%(HEAD)%00%(objectname)%00%(refname)%00%(upstream)%00%(symref)",
            "refs/heads",
            "refs/remotes",
        ],
    )?;
    let mut current = None;
    let mut remotes = vec![];
    for line in refs.lines() {
        let mut fields = line.split('\0');
        let mark = fields.next()?;
        let hash = fields.next()?;
        let name = fields.next()?;
        let upstream = fields.next()?;
        let symbolic = fields.next()?;
        if let Some(branch) = name.strip_prefix("refs/heads/") {
            if mark == "*" {
                current = Some((
                    branch,
                    hash,
                    upstream.strip_prefix("refs/remotes/").unwrap_or(upstream),
                ));
            }
        } else if let Some(remote) = name.strip_prefix("refs/remotes/") {
            if symbolic.is_empty() {
                remotes.push((remote, hash));
            }
        }
    }
    let Some((branch, head, upstream)) = current else {
        return Some(());
    };
    if upstream.is_empty() {
        page["pushNotice"] = json!(if remotes
            .iter()
            .any(|(r, _)| r.split_once('/').is_some_and(|(_, name)| name == branch))
        {
            "当前分支未设置上游"
        } else {
            "当前分支尚未发布"
        });
        return Some(());
    }
    let Some(&(_, target)) = remotes.iter().find(|(name, _)| *name == upstream) else {
        page["pushNotice"] = json!("当前分支没有可用的远端跟踪分支");
        return Some(());
    };
    if head != target {
        let valid =
            |s: &str| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit());
        if !valid(head) || !valid(target) {
            return None;
        }
        let diff = run(
            root,
            &["rev-list", "--left-right", &format!("{head}...{target}")],
        )?;
        if diff.is_empty() {
            return None;
        }
        let mut ahead = HashSet::new();
        for line in diff.lines() {
            let hash = line.get(1..)?;
            if !valid(hash) || !line.starts_with(['<', '>']) {
                return None;
            }
            if line.starts_with('<') {
                ahead.insert(hash);
            }
        }
        for commit in page["commits"].as_array_mut()? {
            if ahead.contains(commit["hash"].as_str()?) {
                commit["unpushedTo"] = json!(upstream);
            }
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(hash: &str, parents: &str) -> String {
        format!("{hash}\x1f{parents}\x1f张\x1fdate\x1fHEAD -> main, tag: v1\x1f title \x1f body\n\x1e\n")
    }

    #[test]
    fn merge_keeps_through_lanes_and_joins_existing_parent() {
        let log = row("d", "b c") + &row("c", "a") + &row("b", "a") + &row("a", "");
        let page = parse(&log).unwrap();
        let rows = &page["commits"];
        assert_eq!(rows[0]["parentLanes"], json!([0, 1]));
        assert_eq!(rows[0]["refs"], json!(["HEAD -> main", "tag: v1"]));
        assert_eq!(rows[1]["through"], json!([0]));
        assert_eq!(rows[2]["parentLanes"], json!([1]));
        assert_eq!(rows[3]["lane"], 1);
        assert_eq!(rows[3]["incoming"], true);
        assert_eq!(rows[3]["body"], "body");
        assert_eq!(page["hasMore"], false);
    }

    #[test]
    fn stops_at_two_hundred_rows() {
        let page = parse(&row("a", "").repeat(201)).unwrap();
        assert_eq!(page["commits"].as_array().unwrap().len(), 200);
        assert_eq!(page["hasMore"], true);
    }
}
