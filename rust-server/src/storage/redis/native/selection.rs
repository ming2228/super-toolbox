// Match the compatibility path's byte-oriented Redis glob, including reversed
// signed-byte ranges. No recursive backtracking on user-provided patterns.
use super::{trim_key, Failure, HashMap, HashSet, Outcome, Value};

fn class(g: &[u8], mut p: usize, b: u8) -> Option<usize> {
    let negate = g.get(p) == Some(&b'^');
    p += usize::from(negate);
    let mut hit = false;
    while p < g.len() && g[p] != b']' {
        if g[p] == b'\\' && p + 1 < g.len() {
            hit |= b == g[p + 1];
            p += 2;
        } else if p + 2 < g.len() && g[p + 1] == b'-' {
            let (a, z) = (g[p] as i8, g[p + 2] as i8);
            hit |= (a.min(z)..=a.max(z)).contains(&(b as i8));
            p += 3;
        } else {
            hit |= g[p] == b;
            p += 1;
        }
    }
    (hit != negate).then_some((p + 1).min(g.len()))
}

fn matches(key: &str, glob: &str) -> bool {
    if glob == "*" {
        return true;
    }
    let (k, g) = (key.as_bytes(), glob.as_bytes());
    let (mut i, mut p, mut star, mut retry) = (0, 0, None, 0);
    while i < k.len() {
        let next = match g.get(p) {
            Some(b'*') => {
                p += 1;
                star = Some(p);
                retry = i;
                continue;
            }
            Some(b'?') => Some(p + 1),
            Some(b'[') => class(g, p + 1, k[i]),
            literal => {
                let pos = p + usize::from(literal == Some(&b'\\') && p + 1 < g.len());
                (g.get(pos) == Some(&k[i])).then_some(pos + 1)
            }
        };
        if let Some(next) = next {
            p = next;
            i += 1;
        } else if let Some(start) = star {
            p = start;
            retry += 1;
            i = retry;
        } else {
            return false;
        }
    }
    g[p..].iter().all(|&b| b == b'*')
}

pub(super) struct Plan {
    delimiter: String,
    prefixes: HashSet<String>,
    folders: HashMap<String, bool>,
    exact: HashMap<String, bool>,
    filter: String,
    pub pattern: Option<String>,
    pub explicit: Vec<String>,
}

fn invalid(message: &str) -> Failure {
    Failure(400, message.into())
}
fn array<'a>(body: &'a Value, name: &str) -> Outcome<&'a [Value]> {
    match body.get(name) {
        None => Ok(&[]),
        Some(Value::Array(a)) => Ok(a),
        _ => Err(invalid("删除范围格式无效")),
    }
}

impl Plan {
    pub fn new(body: &Value, delimiter: &str) -> Outcome<Self> {
        let folders = array(body, "folders")?;
        let keys = array(body, "keys")?;
        let prefixes = array(body, "prefixes")?;
        let filter = match body.get("filterPattern") {
            None => "",
            Some(Value::String(s)) => trim_key(s),
            _ => return Err(invalid("删除范围格式无效")),
        };
        let filter = if filter.is_empty() {
            "*".into()
        } else if filter.contains(['*', '?', '[', ']']) {
            filter.to_owned()
        } else {
            format!("*{filter}*")
        };
        let prefixes = prefixes
            .iter()
            .map(|s| {
                s.as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| invalid("删除前缀不能为空"))
            })
            .collect::<Outcome<HashSet<_>>>()?;
        let mut paths = HashMap::new();
        let mut exact = HashMap::new();
        let mut explicit = vec![];
        for rule in folders {
            let error = || invalid("无效的文件夹路径");
            let segments = rule["path"]
                .as_array()
                .filter(|a| !a.is_empty())
                .ok_or_else(error)?;
            let mut prefix = String::new();
            for s in segments {
                prefix.push_str(
                    s.as_str()
                        .filter(|s| !s.is_empty() && !s.contains(delimiter))
                        .ok_or_else(error)?,
                );
                prefix.push_str(delimiter);
            }
            if paths
                .insert(prefix, rule["selected"].as_bool().ok_or_else(error)?)
                .is_some()
            {
                return Err(invalid("文件夹选择重复"));
            }
        }
        for rule in keys {
            let error = || invalid("无效或重复的 Key");
            let key = rule["key"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(error)?;
            let yes = rule["selected"].as_bool().ok_or_else(error)?;
            if exact.insert(key.to_owned(), yes).is_some() {
                return Err(error());
            }
            if yes {
                explicit.push(key.to_owned());
            }
        }
        let mut roots = prefixes.iter().collect::<HashSet<_>>();
        roots.extend(paths.iter().filter_map(|(s, &yes)| yes.then_some(s)));
        let pattern = if let Some(&root) = roots.iter().next() {
            let mut pattern = String::new();
            if roots.len() == 1 && explicit.iter().all(|k| k.starts_with(root)) {
                for c in root.chars() {
                    if "*?[]\\".contains(c) {
                        pattern.push('\\');
                    }
                    pattern.push(c);
                }
            }
            pattern.push('*');
            explicit.clear();
            Some(pattern)
        } else if explicit.is_empty() {
            return Err(invalid("请先选择要删除的 Key、文件夹或前缀"));
        } else {
            None
        };
        Ok(Self {
            delimiter: delimiter.into(),
            prefixes,
            folders: paths,
            exact,
            filter,
            pattern,
            explicit,
        })
    }
    pub fn selected(&self, key: &str) -> bool {
        let selected = self
            .exact
            .get(key)
            .copied()
            .or_else(|| {
                // Forward non-overlapping matches preserve multi-character separators.
                key.match_indices(&self.delimiter)
                    .filter_map(|(i, s)| self.folders.get(&key[..i + s.len()]).copied())
                    .last()
            })
            .unwrap_or_else(|| self.prefixes.iter().any(|p| key.starts_with(p)));
        selected && matches(key, &self.filter)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn exact_overrides_deepest_folder_and_prefix() {
        let plan=Plan::new(&json!({"prefixes":["a"],"folders":[{"path":["a","skip"],"selected":false},{"path":["a","skip","open"],"selected":true}],"keys":[{"key":"a::skip::yes","selected":true},{"key":"a::skip::open::no","selected":false}]}),"::").unwrap();
        for key in ["a::skip::yes", "a::skip::open::yes", "ab"] {
            assert!(plan.selected(key));
        }
        for key in ["a::skip::open::no", "a::skip::x", "b"] {
            assert!(!plan.selected(key));
        }
    }
    #[test]
    fn literal_prefix_and_byte_globs() {
        let plan = Plan::new(&json!({"prefixes":[" [x]*?\\ "]}), ":").unwrap();
        assert_eq!(plan.pattern.as_deref(), Some(r" \[x\]\*\?\\ *"));
        assert!(!matches("a:中", "a:?"));
        assert!(matches("a:中", "a:???"));
        assert!(matches("a:z*", "*:[z-a]\\*"));
        assert!(!matches("a:z*", "*:[^a-z]?"));
        for body in [
            json!({}),
            json!({"keys":[{"key":"k","selected":false}]}),
            json!({"folders":[{"path":["a:b"],"selected":true}]}),
            json!({"prefixes":[""]}),
        ] {
            assert!(Plan::new(&body, ":").is_err());
        }
    }
}
