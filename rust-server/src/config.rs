use serde::Deserialize;
use std::{
    env, fs,
    io::{ErrorKind, Write},
    net::Ipv6Addr,
    path::{Path, PathBuf},
};

const TEMPLATE: &str = r#"# Super Toolbox 独立服务配置。修改后请重启服务。
# 环境变量 SUPER_TOOLBOX_BIND（主机:端口）、SUPER_TOOLBOX_DATA、SUPER_TOOLBOX_WEB 优先。
[server]
# 默认仅本机可访问，请勿将服务直接暴露到公网。
host = "127.0.0.1"
# 端口范围 1 至 65535，占用时启动失败。
port = 47864
# 相对路径以可执行文件所在目录为基准。请勿将数据放在静态资源目录内。
data_dir = "./data"
# 前端独立部署时设为 false，仅提供 API，无需部署 web 目录。
web_enabled = true
web_dir = "./web"
# 允许跨域访问 API 的可信前端来源，例如 ["https://web.example.com"]。默认仅同源。
web_origins = []
"#;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    server: Server,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Server {
    host: Option<String>,
    port: Option<u16>,
    data_dir: Option<PathBuf>,
    web_enabled: Option<bool>,
    web_dir: Option<PathBuf>,
    #[serde(default)]
    web_origins: Vec<String>,
}

#[derive(Debug)]
pub struct Settings {
    pub bind: String,
    pub data: PathBuf,
    pub web_enabled: bool,
    pub web: PathBuf,
    pub web_origins: Vec<String>,
}

pub fn load() -> Result<Settings, Box<dyn std::error::Error>> {
    let exe = env::current_exe()?;
    let root = exe.parent().ok_or("无法确定程序所在目录")?;
    Ok(read_settings(root, super_toolbox_server::config_env::var_os)?)
}

fn read_settings(
    root: &Path,
    var: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Result<Settings, String> {
    let path = root.join("config.toml");
    let read = || fs::read_to_string(&path);
    let text = match read() {
        Err(e) if e.kind() == ErrorKind::NotFound => {
            // 多个进程同时首次启动时，其他进程只能读到完整配置。
            let mut file = tempfile::NamedTempFile::new_in(root)
                .map_err(|e| format!("无法创建 {}: {e}", path.display()))?;
            file.write_all(TEMPLATE.as_bytes())
                .map_err(|e| format!("无法写入 {}: {e}", path.display()))?;
            match file.persist_noclobber(&path) {
                Ok(_) => Ok(TEMPLATE.to_owned()),
                Err(e) if e.error.kind() == ErrorKind::AlreadyExists => read(),
                Err(e) => return Err(format!("无法保存 {}: {e}", path.display())),
            }
        }
        result => result,
    }
    .map_err(|e| format!("无法读取 {}: {e}", path.display()))?;
    let server = toml::from_str::<Config>(&text)
        .map_err(|e| format!("{} 解析失败: {e}", path.display()))?
        .server;
    let (host, port) = match var("BIND") {
        Some(value) => {
            let (host, port) = value
                .to_str()
                .and_then(|s| s.rsplit_once(':'))
                .ok_or("SUPER_TOOLBOX_BIND 应为 主机:端口")?;
            (
                host.to_owned(),
                port.parse::<u16>()
                    .map_err(|_| "SUPER_TOOLBOX_BIND 端口范围为 1 至 65535")?,
            )
        }
        None => (
            server.host.unwrap_or_else(|| "127.0.0.1".into()),
            server.port.unwrap_or(47864),
        ),
    };
    if port == 0 {
        return Err("server.port 或 SUPER_TOOLBOX_BIND 端口范围为 1 至 65535".into());
    }
    let host = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&host);
    let bind = if let Ok(ip) = host.parse::<Ipv6Addr>() {
        format!("[{ip}]:{port}")
    } else if host.is_empty()
        || host.contains([':', '[', ']', '/'])
        || host.contains(char::is_whitespace)
    {
        return Err("server.host 或 SUPER_TOOLBOX_BIND 的主机地址无效".into());
    } else {
        format!("{host}:{port}")
    };
    let directory = |key: &str, value: Option<PathBuf>, default: &str| {
        let dir = var(key)
            .map(PathBuf::from)
            .or(value)
            .unwrap_or_else(|| default.into());
        if dir.as_os_str().is_empty() {
            return Err(format!(
                "{} 或 SUPER_TOOLBOX_{key} 中的目录不能为空",
                path.display()
            ));
        }
        Ok(root.join(dir))
    };
    Ok(Settings {
        bind,
        web_origins: server.web_origins,
        data: directory("DATA", server.data_dir, "data")?,
        web_enabled: server.web_enabled.unwrap_or(true),
        web: directory("WEB", server.web_dir, "web")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_defaults_and_preserves_custom_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let settings = read_settings(root, |_| None).unwrap();
        assert_eq!(settings.bind, "127.0.0.1:47864");
        assert_eq!(settings.data, root.join("data"));
        assert!(settings.web_enabled);
        assert_eq!(settings.web, root.join("web"));
        let path = root.join("config.toml");
        let custom = "[server]\nhost='::1'\nport=8080\ndata_dir='db'\nweb_dir='assets'";
        fs::write(&path, custom).unwrap();
        let settings = read_settings(root, |_| None).unwrap();
        assert_eq!(settings.bind, "[::1]:8080");
        assert_eq!(settings.data, root.join("db"));
        assert!(settings.web_enabled);
        assert_eq!(settings.web, root.join("assets"));
        assert_eq!(fs::read_to_string(path).unwrap(), custom);
    }

    #[test]
    fn api_only_does_not_require_web_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::write(root.join("config.toml"), "[server]\nweb_enabled=false").unwrap();
        let settings = read_settings(root, |_| None).unwrap();
        assert!(!settings.web_enabled);
        assert!(!settings.web.exists());
    }

    #[test]
    fn environment_overrides_all_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let absolute = root.join("static");
        let settings = read_settings(root, |key| {
            Some(match key {
                "BIND" => "localhost:9000".into(),
                "DATA" => "store".into(),
                "WEB" => absolute.clone().into(),
                _ => unreachable!(),
            })
        })
        .unwrap();
        assert_eq!(settings.bind, "localhost:9000");
        assert_eq!(settings.data, root.join("store"));
        assert_eq!(settings.web, absolute);
    }

    #[test]
    fn rejects_invalid_config_and_bind_without_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for bind in ["127.0.0.1:0", "localhost", ":80", "localhost:65536"] {
            assert!(read_settings(root, |_| Some(bind.into())).is_err());
        }
        for field in [
            "port=0",
            "port=65536",
            "port=-1",
            "web_enabled='false'",
            "port=",
            "prot=80",
            "host=''",
            "data_dir=''",
        ] {
            let path = root.join("config.toml");
            let invalid = format!("[server]\n{field}");
            fs::write(&path, &invalid).unwrap();
            assert!(read_settings(root, |_| None).is_err());
            assert_eq!(fs::read_to_string(path).unwrap(), invalid);
        }
    }
}
