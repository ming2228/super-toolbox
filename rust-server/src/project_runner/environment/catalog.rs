//! Resolve a concrete archive on the server. Clients never supply an installation URL.
use super::{
    download::{client, network, MAX_DOWNLOAD},
    Kind,
};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const FEED: &str = "https://download.jetbrains.com/jdk/feed/v1/jdks.json";
mod maven;

#[derive(Clone, Copy, Serialize)]
pub(super) struct Source {
    pub source: &'static str,
    pub label: &'static str,
    host: &'static str,
}

const fn site(source: &'static str, label: &'static str, host: &'static str) -> Source {
    Source {
        source,
        label,
        host,
    }
}

const MAVEN_SITES: &[Source] = &[
    site("aliyun", "阿里云", "mirrors.aliyun.com"),
    site("tencent", "腾讯云", "mirrors.cloud.tencent.com"),
    site("sjtu", "上海交大", "mirrors.sjtug.sjtu.edu.cn"),
    site("central", "Maven Central", "repo.maven.apache.org"),
    site("apache", "Apache", "dlcdn.apache.org"),
];
const JDK_SITES: &[Source] = &[
    site(
        "dragonwell-aliyun",
        "阿里云 · Dragonwell",
        "dragonwell.oss-cn-shanghai.aliyuncs.com",
    ),
    site("corretto", "AWS · Corretto", "corretto.aws"),
    site("zulu", "Azul 官方 · Zulu", "cdn.azul.com"),
    site("microsoft", "微软官方 · OpenJDK", "aka.ms"),
    site(
        "openjdk-huawei",
        "华为云 · OpenJDK",
        "mirrors.huaweicloud.com",
    ),
    site(
        "temurin-tuna",
        "清华大学 · Temurin",
        "mirrors.tuna.tsinghua.edu.cn",
    ),
    site("temurin", "GitHub · Temurin", "github.com"),
    site("dragonwell", "GitHub · Dragonwell", "github.com"),
    site("liberica", "GitHub · Liberica", "github.com"),
    site(
        "jbr",
        "JetBrains 官方 · JBR",
        "cache-redirector.jetbrains.com",
    ),
    site("openjdk", "Oracle 官方 · OpenJDK", "download.java.net"),
];

pub(super) fn source(kind: Kind, id: &str) -> Result<Source, String> {
    let sites = match kind {
        Kind::Jdk => JDK_SITES,
        Kind::Maven => MAVEN_SITES,
    };
    sites
        .iter()
        .find(|s| s.source == id)
        .copied()
        .ok_or_else(|| "请选择有效的下载源".into())
}

// Only allow the selected site's own file delivery endpoints, never another selectable mirror.
pub(super) fn redirect_allowed(origin: &Url, to: &Url) -> bool {
    let (Some(from), Some(host)) = (origin.host_str(), to.host_str()) else {
        return false;
    };
    secure(to)
        && (from == host
            || matches!(
                (from, host),
                ("download.jetbrains.com", "download-cdn.jetbrains.com")
                    | (
                        "github.com",
                        "release-assets.githubusercontent.com" | "objects.githubusercontent.com"
                    )
                    | (
                        "aka.ms",
                        "download.visualstudio.microsoft.com" | "download.microsoft.com"
                    )
                    | (
                        "cache-redirector.jetbrains.com",
                        "d2xrhe97vsfxuc.cloudfront.net" | "download-cdn.jetbrains.com"
                    )
                    | ("mirrors.sjtug.sjtu.edu.cn", "ftp.sjtu.edu.cn")
            ))
}

fn secure(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

#[derive(Clone, Serialize)]
pub(super) struct Choice {
    #[serde(flatten)]
    site: Source,
    versions: Vec<String>,
    #[serde(rename = "archiveVersions", skip_serializing_if = "Vec::is_empty")]
    archive_versions: Vec<String>,
}

#[derive(Debug)]
pub(super) struct Package {
    pub link: String,
    pub checksum: String,
    pub size: Option<u64>,
    pub release: String,
    pub version: String,
}

#[derive(Deserialize)]
struct Feed {
    jdks: Vec<Build>,
}
#[derive(Deserialize)]
struct Build {
    vendor: String,
    #[serde(default)]
    product: Option<String>,
    jdk_version_major: u32,
    packages: Vec<Binary>,
}
#[derive(Deserialize)]
struct Binary {
    os: String,
    arch: String,
    url: String,
    version: String,
    archive_file_name: String,
    archive_size: u64,
    sha256: String,
    package_type: String,
}

async fn feed() -> Result<Arc<Feed>, String> {
    // One bounded, shared metadata fetch for all majors and all authorized accounts.
    static CACHE: Mutex<Option<(Instant, Arc<Feed>)>> = Mutex::const_new(None);
    let mut cache = CACHE.lock().await;
    if let Some((time, entries)) = &*cache {
        if time.elapsed() < Duration::from_secs(3600) {
            return Ok(entries.clone());
        }
    }
    let feed: Feed = read_catalog(FEED, "JetBrains").await?;
    if feed.jdks.is_empty() {
        return Err("JetBrains JDK 版本清单为空".into());
    }
    let feed = Arc::new(feed);
    *cache = Some((Instant::now(), feed.clone()));
    Ok(feed)
}

async fn read_catalog<T: serde::de::DeserializeOwned>(
    url: &str,
    provider: &str,
) -> Result<T, String> {
    let mut response = client()?
        .get(url)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("{provider} JDK 版本清单获取失败，{}", network(e)))?;
    let mut data = Vec::new();
    while let Some(bytes) = response.chunk().await.map_err(network)? {
        if data.len() + bytes.len() > 4 * 1024 * 1024 {
            return Err("JDK 版本清单过大".into());
        }
        data.extend_from_slice(&bytes);
    }
    serde_json::from_slice(&data).map_err(|_| format!("{provider} JDK 版本清单格式错误"))
}

// JetBrains lists glibc builds as Linux. Keep musl servers on the Alpine-specific
// Adoptium catalog instead of offering incompatible Linux archives.
async fn platform_feed(major: u32, (os, arch): (&str, &str)) -> Result<Arc<Feed>, String> {
    if os != "alpine-linux" {
        return feed().await;
    }
    #[derive(Deserialize)]
    struct Asset {
        os: String,
        architecture: String,
        package: Archive,
    }
    #[derive(Deserialize)]
    struct Archive {
        name: String,
        link: String,
        size: u64,
        checksum: String,
    }
    #[derive(Deserialize)]
    struct Release {
        binaries: Vec<Asset>,
    }
    let cpu = if arch == "x86_64" { "x64" } else { arch };
    let url = format!("https://api.adoptium.net/v3/assets/feature_releases/{major}/ga?architecture={cpu}&image_type=jdk&jvm_impl=hotspot&os=alpine-linux&page_size=10&vendor=eclipse");
    let releases: Vec<Release> = read_catalog(&url, "Adoptium").await?;
    let packages = releases
        .into_iter()
        .flat_map(|r| r.binaries)
        .filter(|a| a.architecture == cpu && a.os == os)
        .map(|a| Binary {
            os: a.os,
            arch: arch.into(),
            url: a.package.link,
            archive_file_name: a.package.name,
            archive_size: a.package.size,
            sha256: a.package.checksum,
            package_type: "targz".into(),
            version: String::new(),
        })
        .collect();
    Ok(Arc::new(Feed {
        jdks: vec![Build {
            vendor: "Eclipse".into(),
            product: Some("Temurin".into()),
            jdk_version_major: major,
            packages,
        }],
    }))
}

fn platform() -> Result<(&'static str, &'static str), String> {
    use std::env::consts::{ARCH, OS};
    let os = match OS {
        "macos" => "macOS",
        "windows" => "windows",
        "linux" if cfg!(target_env = "musl") => "alpine-linux",
        "linux" => "linux",
        _ => return Err("此服务端系统暂无匹配的 JDK 安装包".into()),
    };
    if !matches!(ARCH, "x86_64" | "aarch64") {
        return Err("此服务端处理器暂无匹配的 JDK 安装包".into());
    }
    Ok((os, ARCH))
}

fn release_major(value: &str) -> Option<u32> {
    if value.len() > 60 {
        return None;
    }
    let value = value.strip_prefix("1.8.").map_or(value, |_| "8");
    value.split(['.', '+', '_', '-']).next()?.parse().ok()
}

fn numbers(s: &str) -> impl Iterator<Item = u32> + '_ {
    s.split(|c: char| !c.is_ascii_digit())
        .filter_map(|n| n.parse().ok())
}

fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let (av, ab) = a.split_once('+').unwrap_or((a, ""));
    let (bv, bb) = b.split_once('+').unwrap_or((b, ""));
    numbers(av)
        .cmp(numbers(bv))
        .then_with(|| numbers(ab).cmp(numbers(bb)))
}

fn jdk_package(site: Source, build: &Build, bin: &Binary) -> Option<Package> {
    let file = bin.archive_file_name.as_str();
    if !(1..=MAX_DOWNLOAD).contains(&bin.archive_size)
        || bin.sha256.len() != 64
        || !bin.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        || file.len() > 240
        || !file
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-+".contains(&b))
        || !matches!(
            (bin.package_type.as_str(), file.rsplit_once('.')?.1),
            ("zip", "zip") | ("targz", "gz")
        )
    {
        return None;
    }
    let url = Url::parse(&bin.url).ok()?;
    if !secure(&url)
        || !url.path().ends_with(&format!("/{file}"))
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let major = build.jdk_version_major;
    let os = if bin.os == "macOS" { "mac" } else { &bin.os };
    let arch = if bin.arch == "x86_64" {
        "x64"
    } else {
        &bin.arch
    };
    let mut version = bin.version.clone();
    let mut link = bin.url.clone();
    let product = match (site.source, build.vendor.as_str(), build.product.as_deref()) {
        ("dragonwell" | "dragonwell-aliyun", "Alibaba", Some("Dragonwell")) => {
            let base = format!("https://github.com/dragonwell-project/dragonwell{major}/releases/download/dragonwell-standard-");
            let tag = link.strip_prefix(&base)?.split_once("_jdk")?.0;
            version = file
                .strip_prefix("Alibaba_Dragonwell_Standard_")?
                .split_once('_')?
                .0
                .to_owned();
            if version != tag.replace("%2B", ".").replace('+', ".") {
                return None;
            }
            if site.source == "dragonwell-aliyun" {
                link = format!("https://{}/{tag}/{file}", site.host);
            }
            "dragonwell"
        }
        ("openjdk" | "openjdk-huawei", "Oracle", Some("OpenJDK")) => {
            version = file.strip_prefix("openjdk-")?.split_once('_')?.0.to_owned();
            if site.source == "openjdk-huawei" {
                link = format!("https://{}/openjdk/{version}/{file}", site.host);
            }
            "openjdk"
        }
        ("temurin" | "temurin-tuna", "Eclipse", Some("Temurin")) => {
            if !link.starts_with(&format!(
                "https://github.com/adoptium/temurin{major}-binaries/releases/download/"
            )) {
                return None;
            }
            let build_no = file
                .split_once("_hotspot_")?
                .1
                .trim_end_matches(".tar.gz")
                .trim_end_matches(".zip");
            version = if major == 8 {
                let (update, b) = build_no.strip_prefix("8u")?.split_once('b')?;
                format!("8.0.{update}+{}", b.parse::<u32>().ok()?)
            } else {
                build_no.replace('_', "+")
            };
            if site.source == "temurin-tuna" {
                link = format!(
                    "https://{}/Adoptium/{major}/jdk/{arch}/{os}/{file}",
                    site.host
                );
            }
            "temurin"
        }
        ("corretto", "Amazon", Some("Corretto")) => {
            version = file
                .strip_prefix("amazon-corretto-")?
                .split_once('-')?
                .0
                .to_owned();
            "corretto"
        }
        ("zulu", "Azul", _) => {
            version = file.strip_prefix("zulu")?.split_once('-')?.0.to_owned();
            "zulu"
        }
        ("microsoft", "Microsoft", Some("OpenJDK")) => "microsoft",
        ("liberica", "BellSoft", Some("Liberica JDK"))
            if link.starts_with("https://github.com/bell-sw/Liberica/")
                && !file.contains("-full.") =>
        {
            "liberica"
        }
        ("jbr", "JetBrains", Some("Runtime")) if file.starts_with("jbrsdk-") => "jbr",
        _ => return None,
    };
    if version.is_empty()
        || version.len() > 60
        || !version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+-_".contains(&b))
        || release_major(&version) != Some(major)
        || Url::parse(&link).ok()?.host_str() != Some(site.host)
    {
        return None;
    }
    Some(Package {
        link,
        checksum: bin.sha256.clone(),
        size: Some(bin.archive_size),
        release: format!("{product}-{version}"),
        version,
    })
}

fn packages(feed: &Feed, site: Source, (os, arch): (&str, &str), major: u32) -> Vec<Package> {
    let mut result = feed
        .jdks
        .iter()
        .filter(|b| b.jdk_version_major == major)
        .flat_map(|b| {
            b.packages
                .iter()
                .filter(move |p| p.os == os && p.arch == arch)
                .filter_map(move |p| jdk_package(site, b, p))
        })
        .collect::<Vec<_>>();
    result.sort_by(|a, b| compare_versions(&b.version, &a.version));
    result.dedup_by(|a, b| a.version == b.version);
    result
}

pub(super) async fn versions(kind: Kind, series: &str) -> Result<Vec<Choice>, String> {
    if kind == Kind::Maven {
        return maven::versions(series).await;
    }
    if !matches!(series, "8" | "11" | "17" | "21" | "25") {
        return Err("不支持的 JDK 版本".into());
    }
    let platform = platform()?;
    let major = series.parse().map_err(|_| "不支持的 JDK 版本")?;
    let feed = platform_feed(major, platform).await?;
    let choices = JDK_SITES
        .iter()
        .filter_map(|&site| {
            let versions: Vec<_> = packages(&feed, site, platform, major)
                .into_iter()
                .map(|p| p.version)
                .collect();
            (!versions.is_empty()).then_some(Choice {
                site,
                versions,
                archive_versions: vec![],
            })
        })
        .collect::<Vec<_>>();
    if choices.is_empty() {
        return Err(format!(
            "服务端 {} / {} 暂无可用的 JDK {series}，请切换主版本或手动添加",
            platform.0, platform.1
        ));
    }
    Ok(choices)
}

pub(super) async fn resolve(kind: Kind, site: Source, version: &str) -> Result<Package, String> {
    if kind == Kind::Maven {
        return maven::resolve(site, version).await;
    }
    let major = release_major(version)
        .filter(|v| matches!(v, 8 | 11 | 17 | 21 | 25))
        .ok_or("请选择具体的 JDK 发行版本")?;
    let platform = platform()?;
    let feed = platform_feed(major, platform).await?;
    packages(&feed, site, platform, major)
        .into_iter()
        .find(|p| p.version == version)
        .ok_or_else(|| "下载源或发行版本与服务端平台不匹配，请重新选择".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(vendor: &str, product: &str, url: &str, os: &str, arch: &str) -> Build {
        let name = url.rsplit('/').next().unwrap();
        Build {
            vendor: vendor.into(),
            product: Some(product.into()),
            jdk_version_major: 17,
            packages: vec![Binary {
                os: os.into(),
                arch: arch.into(),
                url: url.into(),
                version: "17.0.2".into(),
                archive_file_name: name.into(),
                archive_size: 1234,
                sha256: "a".repeat(64),
                package_type: if name.ends_with(".zip") {
                    "zip"
                } else {
                    "targz"
                }
                .into(),
            }],
        }
    }

    #[test]
    fn patch_precedes_build_in_version_order() {
        assert!(compare_versions("17.0.21.1+2", "17.0.21+9").is_gt());
        assert!(compare_versions("17.0.21+10", "17.0.21+9").is_gt());
    }

    #[test]
    fn selected_mirror_uses_the_same_artifact_and_only_the_requested_platform() {
        let cases = [
            (fixture("Oracle","OpenJDK","https://download.java.net/java/GA/jdk17.0.2/hash/8/GPL/openjdk-17.0.2_macos-aarch64_bin.tar.gz","macOS","aarch64"),
            "openjdk-huawei","openjdk","https://mirrors.huaweicloud.com/openjdk/17.0.2/openjdk-17.0.2_macos-aarch64_bin.tar.gz"),
            (fixture("Alibaba","Dragonwell","https://github.com/dragonwell-project/dragonwell17/releases/download/dragonwell-standard-17.0.21.1.22%2B2_jdk-17.0.21.1-ga/Alibaba_Dragonwell_Standard_17.0.21.1.22.2_x64_windows.zip","windows","x86_64"),
            "dragonwell-aliyun","dragonwell","https://dragonwell.oss-cn-shanghai.aliyuncs.com/17.0.21.1.22%2B2/Alibaba_Dragonwell_Standard_17.0.21.1.22.2_x64_windows.zip"),
            (fixture("Eclipse","Temurin","https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_aarch64_linux_hotspot_17.0.21.1_2.tar.gz","linux","aarch64"),
            "temurin-tuna","temurin","https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/aarch64/linux/OpenJDK17U-jdk_aarch64_linux_hotspot_17.0.21.1_2.tar.gz")
        ];
        for (build, mirror, origin, expected) in cases {
            let data = Feed { jdks: vec![build] };
            let bin = &data.jdks[0].packages[0];
            let platform = (&*bin.os, &*bin.arch);
            let mirror = source(Kind::Jdk, mirror).unwrap();
            let direct = packages(&data, source(Kind::Jdk, origin).unwrap(), platform, 17)
                .pop()
                .unwrap();
            let mirrored = packages(&data, mirror, platform, 17).pop().unwrap();
            assert_eq!(mirrored.link, expected);
            assert_eq!(direct.link, bin.url);
            assert_eq!(mirrored.release, direct.release);
            assert_eq!(mirrored.checksum, direct.checksum);
            assert!(packages(&data, mirror, platform, 8).is_empty());
            assert!(packages(&data, mirror, ("wrong", platform.1), 17).is_empty());
            assert!(packages(&data, mirror, (platform.0, "wrong"), 17).is_empty());
        }
    }

    #[test]
    fn only_selected_delivery_hosts_are_allowed() {
        let sjtu = Url::parse("https://mirrors.sjtug.sjtu.edu.cn/").unwrap();
        assert!(redirect_allowed(
            &sjtu,
            &Url::parse("https://ftp.sjtu.edu.cn/sites/www.apache.org/").unwrap()
        ));
        for url in [
            "https://mirrors.aliyun.com/test",
            "http://ftp.sjtu.edu.cn/",
            "https://ftp.sjtu.edu.cn:8080/",
            "https://127.0.0.1/release",
            "https://user@ftp.sjtu.edu.cn/test",
            "https://ftp.sjtu.edu.cn.evil.example/test",
        ] {
            assert!(!redirect_allowed(&sjtu, &Url::parse(url).unwrap()));
        }
        assert!(source(Kind::Maven, "temurin").is_err());
        assert!(source(Kind::Jdk, "aliyun").is_err());
        assert!(source(Kind::Jdk, "https://github.com").is_err());
    }

    #[tokio::test]
    #[ignore = "读取 JetBrains 的在线 JDK 清单，不下载二进制文件"]
    async fn live_platform_matrix() {
        let data = feed().await.unwrap();
        for os in ["macOS", "windows", "linux"] {
            for arch in ["x86_64", "aarch64"] {
                for major in [8, 11, 17, 21, 25] {
                    let choices: Vec<_> = JDK_SITES
                        .iter()
                        .flat_map(|site| packages(&data, *site, (os, arch), major))
                        .collect();
                    if (os, arch, major) != ("windows", "aarch64", 8) {
                        assert!(!choices.is_empty(), "{os} {arch} {major}");
                    }
                    for package in &choices {
                        assert_eq!(release_major(&package.version), Some(major));
                        assert!(data
                            .jdks
                            .iter()
                            .filter(|j| j.jdk_version_major == major)
                            .flat_map(|j| &j.packages)
                            .any(|b| b.os == os
                                && b.arch == arch
                                && b.sha256 == package.checksum
                                && Some(b.archive_size) == package.size));
                    }
                    println!("{os}/{arch} JDK {major} {} choices", choices.len());
                }
            }
        }
    }
}
