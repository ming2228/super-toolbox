//! Build links from trusted origins and numeric versions, never from directory hrefs.
use super::{client, compare_versions, network, Choice, Package, Source, MAVEN_SITES};
use futures_util::future::join_all;
use reqwest::Client;
use std::{
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const ARCHIVE: &str = "https://archive.apache.org/dist/maven/maven-3";
const CURRENT: &str = "https://downloads.apache.org/maven/maven-3";

fn directory(site: Source) -> String {
    let path = match site.source {
        "central" => "maven2/org/apache/maven/apache-maven",
        "apache" => "maven/maven-3",
        _ => "apache/maven/maven-3",
    };
    format!("https://{}/{path}", site.host)
}

async fn read(client: &Client, url: String, limit: usize) -> Result<String, String> {
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(network)?;
    let mut data = Vec::new();
    while let Some(bytes) = response.chunk().await.map_err(network)? {
        if data.len() + bytes.len() > limit {
            return Err("Maven 版本信息过大".into());
        }
        data.extend_from_slice(&bytes);
    }
    String::from_utf8(data).map_err(|_| "Maven 版本信息格式错误".into())
}

// Older distributions have no bin/mvn.cmd. Only offer complete, stable releases.
fn release(value: &str) -> bool {
    let Some((minor, patch)) = value.strip_prefix("3.").and_then(|s| s.split_once('.')) else {
        return false;
    };
    let (Ok(m), Ok(p)) = (minor.parse::<u16>(), patch.parse::<u16>()) else {
        return false;
    };
    (m, p) >= (3, 1)
        && value == format!("3.{m}.{p}")
        && ((m, p) >= (5, 3) || legacy_digest(value).is_some())
}

fn parse(html: &str) -> Vec<String> {
    static LINK: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\bhref\s*=\s*["'](?:[^"'?#]*/)?(3\.\d+\.\d+)/["']"#).unwrap()
    });
    let mut versions: Vec<_> = LINK
        .captures_iter(html)
        .filter(|c| release(&c[1]))
        .map(|c| c[1].to_owned())
        .collect();
    sort(&mut versions);
    versions
}

fn sort(versions: &mut Vec<String>) {
    versions.sort_by(|a, b| compare_versions(b, a));
    versions.dedup();
}

fn combine(site: Source, mut versions: Vec<String>, archive: &[String]) -> Choice {
    let mut archive_versions = Vec::new();
    if site.source == "apache" {
        archive_versions.extend(archive.iter().filter(|v| !versions.contains(v)).cloned());
        versions.extend_from_slice(&archive_versions);
        sort(&mut versions);
    }
    Choice {
        site,
        versions,
        archive_versions,
    }
}

async fn catalog() -> Result<Vec<Choice>, String> {
    // Coalesce concurrent opens. Retry incomplete results sooner than complete lists.
    static CACHE: Mutex<Option<(Instant, Vec<Choice>)>> = Mutex::const_new(None);
    let mut cache = CACHE.lock().await;
    if let Some((expires, choices)) = cache.as_ref() {
        if *expires > Instant::now() {
            return Ok(choices.clone());
        }
    }
    let http = client()?;
    let http = &http;
    let roots = MAVEN_SITES
        .iter()
        .copied()
        .map(directory)
        .chain(std::iter::once(ARCHIVE.into()));
    let mut lists = join_all(roots.map(|root| async move {
        read(http, format!("{root}/"), 1024 * 1024)
            .await
            .map(|html| parse(&html))
            .unwrap_or_default()
    }))
    .await;
    let complete = lists.iter().all(|list| !list.is_empty());
    let archive = lists.pop().unwrap_or_default();
    let choices: Vec<_> = MAVEN_SITES
        .iter()
        .copied()
        .zip(lists)
        .map(|(site, versions)| combine(site, versions, &archive))
        .filter(|choice| !choice.versions.is_empty())
        .collect();
    if choices.is_empty() {
        return Err("未能获取 Maven 稳定版本列表，请检查服务端网络后重试".into());
    }
    let ttl = Duration::from_secs(if complete { 1800 } else { 60 });
    *cache = Some((Instant::now() + ttl, choices.clone()));
    Ok(choices)
}

pub(super) async fn versions(series: &str) -> Result<Vec<Choice>, String> {
    if series.is_empty() {
        return catalog().await;
    }
    if !series
        .strip_prefix("3.")
        .is_some_and(|v| v.parse::<u16>().is_ok_and(|m| m >= 3 && m.to_string() == v))
    {
        return Err("不支持的 Maven 版本".into());
    }
    let mut choices = catalog().await?;
    let prefix = format!("{series}.");
    for choice in &mut choices {
        choice.versions.retain(|v| v.starts_with(&prefix));
        choice.archive_versions.retain(|v| v.starts_with(&prefix));
    }
    choices.retain(|choice| !choice.versions.is_empty());
    if choices.is_empty() {
        return Err("当前没有提供该 Maven 版本的下载源".into());
    }
    Ok(choices)
}

fn parse_digest(text: &str) -> Option<&str> {
    let mut hashes = text
        .split_ascii_whitespace()
        .filter(|s| s.len() == 128 && s.bytes().all(|b| b.is_ascii_hexdigit()));
    let first = hashes.next()?;
    hashes.next().is_none().then_some(first)
}

pub(super) async fn resolve(site: Source, version: &str) -> Result<Package, String> {
    if !release(version) {
        return Err("不支持的 Maven 版本".into());
    }
    let choices = catalog().await?;
    let selected = choices
        .iter()
        .find(|c| c.site.source == site.source && c.versions.iter().any(|v| v == version))
        .ok_or("所选下载源没有该 Maven 版本，请重新选择")?;
    let file = format!("apache-maven-{version}-bin.zip");
    let path = format!("{version}/binaries/{file}");
    let link = if site.source == "central" {
        format!("{}/{version}/{file}", directory(site))
    } else if selected.archive_versions.iter().any(|v| v == version) {
        format!("{ARCHIVE}/{path}")
    } else {
        format!("{}/{path}", directory(site))
    };
    // Always verify against Apache, independently of the selected binary mirror.
    let checksum = if let Some(hash) = legacy_digest(version) {
        hash.to_owned()
    } else {
        let current = choices.iter().any(|c| {
            c.site.source == "apache"
                && c.versions.iter().any(|v| v == version)
                && !c.archive_versions.iter().any(|v| v == version)
        });
        let root = if current { CURRENT } else { ARCHIVE };
        let text = read(&client()?, format!("{root}/{path}.sha512"), 4096)
            .await
            .map_err(|e| format!("无法获取 Apache 官方 SHA-512，{e}"))?;
        parse_digest(&text)
            .ok_or("Apache 官方 SHA-512 格式错误")?
            .to_owned()
    };
    Ok(Package {
        link,
        checksum,
        size: None,
        release: format!("apache-maven-{version}"),
        version: version.into(),
    })
}
// The old ZIPs have no .sha512 sidecar. These digests were cross-checked
// against byte-identical files on both archive.apache.org and Maven Central.
fn legacy_digest(version: &str) -> Option<&'static str> {
    Some(match version {
        "3.3.1" => "cfde1f9fee21a50684ac5d6ea2834e1e03571f8f854bc3e401fbdfff3cf178c55f18e3b57778ea0172881ff3cb5075432e36da11aab84cbc7eb41f61d569c4a3",
        "3.3.3" => "c2ec259dfb3b9326357da46d273c72b6e4f23c3c2f7576e6ce19f766a1f0d72470a7b7fa4377579912b85a17611e6004842b65049d35eeecb0ed55393756fc30",
        "3.3.9" => "6e3aeed4c3c2beb736b2796a3a15f5395e68286d078868636644b6d80b7f20b9b084ec9965d2a56d2e289a8abafb11f415aceb011cd1cb12e7a1611becd8114c",
        "3.5.0" => "2d1354fa3babd62712f60f41bb725b82773d2a4cf32185ec0516a356416f804245a265a5c4dc60d98883b160481c40940ba15af2975929ee7f4c2cdfc5d95055",
        "3.5.2" => "9cdaebb218dfa4eef6179feeaa1d9a9adaab7ebb7f6b5a7004833a0fcc52e8e836628c2a48dac4653a5af3c1d1a679e42d710cb9336b8159dcc71bed648413b9",
        _=>return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stable_numeric_list_and_archive_overlap() {
        let current = parse(
            r#"<a href="3.9.16/"><a href="/sites/a/3.10.3/"><a href='3.9.16/'>
            <a href="3.10.4-rc-1/"><a href="4.0.0-beta/"><a href="3.3.0/"><a href="3.09.03/">"#,
        );
        assert_eq!(current, ["3.10.3", "3.9.16"]);
        let old = parse(r#"<a href="3.9.16/"><a href="3.3.9/"><a href="3.8.8/">"#);
        let entries: Vec<_> = MAVEN_SITES
            .iter()
            .map(|&site| combine(site, current.clone(), &old))
            .collect();
        assert_eq!(
            entries.iter().map(|c| c.site.source).collect::<Vec<_>>(),
            ["aliyun", "tencent", "sjtu", "central", "apache"]
        );
        assert!(entries[..4]
            .iter()
            .all(|c| c.archive_versions.is_empty() && c.versions == current));
        assert_eq!(entries[4].archive_versions, ["3.8.8", "3.3.9"]);
        assert_eq!(entries[4].versions, ["3.10.3", "3.9.16", "3.8.8", "3.3.9"]);
        for v in ["3.3.1", "3.3.3", "3.3.9", "3.5.0", "3.5.2"] {
            let hash = legacy_digest(v).unwrap();
            assert_eq!(parse_digest(hash), Some(hash));
            assert_eq!(parse_digest(&format!("{hash}  file.zip\n")), Some(hash));
            assert!(parse_digest(&format!("{hash} {hash}")).is_none());
        }
        assert!(parse_digest("bad response").is_none());
    }

    #[tokio::test]
    #[ignore = "读取在线 Maven 版本目录和官方校验值"]
    async fn live_maven_versions() {
        let choices = versions("").await.unwrap();
        for c in &choices {
            println!("{} {:?}", c.site.label, c.versions);
        }
        assert_eq!(choices.len(), 5);
        let old = versions("3.8").await.unwrap();
        assert!(old.iter().any(|c| c.site.source == "central"));
        let apache = old.iter().find(|c| c.site.source == "apache").unwrap();
        let pkg = resolve(apache.site, "3.8.8").await.unwrap();
        assert!(pkg.link.starts_with(ARCHIVE));
        assert!(pkg.checksum.len() == 128);
        let first = &choices[0];
        let pkg = resolve(first.site, &first.versions[0]).await.unwrap();
        assert!(pkg.link.starts_with(&directory(first.site)));
        assert!(resolve(first.site, "3.999.99").await.is_err());
    }
}
