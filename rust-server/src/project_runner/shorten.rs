use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::{env, fs, io::Write, path::Path};
use tempfile::TempDir;
use tokio::process::Command;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    #[default]
    Auto,
    None,
    Manifest,
    Argfile,
}

impl Mode {
    pub(super) fn idea(value: &str) -> Self {
        match value {
            "NONE" => Self::None,
            "MANIFEST" => Self::Manifest,
            "ARGS_FILE" => Self::Argfile,
            // IDEA's CLASSPATH_FILE requires its own wrapper.
            _ => Self::Auto,
        }
    }

    pub(super) fn resolve(self, major: Option<u32>) -> Result<Self, &'static str> {
        let modern = major.is_some_and(|v| v >= 9);
        match self {
            Self::Auto if modern => Ok(Self::Argfile),
            Self::Auto => Ok(Self::Manifest),
            Self::Argfile if !modern => {
                Err("@argfile 需要 JDK 9 或更高版本，请检查 JDK 或选择自动模式")
            }
            _ => Ok(self),
        }
    }

    // Keep the directory alive through JVM exit. Only classpath data belongs
    // here, never environment values, VM options, debugger flags or program args.
    pub(super) fn attach(
        self,
        cmd: &mut Command,
        cp: &str,
    ) -> Result<Option<TempDir>, &'static str> {
        // Java class loaders cannot reliably resolve Win32 verbatim paths.
        // Keep the exact paths for cache checks, convert only for the launcher.
        #[cfg(windows)]
        let launch_paths = env::join_paths(env::split_paths(cp).map(|path| {
            if let Some(local) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
                if local.as_bytes().get(1..3) == Some(b":\\") {
                    return std::path::PathBuf::from(local);
                }
                if let Some(share) = local.strip_prefix(r"UNC\") {
                    return std::path::PathBuf::from(format!(r"\\{share}"));
                }
            }
            path
        }))
        .map_err(|_| "无法组装 Java 类路径")?;
        #[cfg(windows)]
        let cp = launch_paths.to_str().ok_or("类路径编码无效")?;
        if self == Self::None {
            cmd.args(["-cp", cp]);
            return Ok(None);
        }
        let dir = tempfile::Builder::new()
            .prefix("super-toolbox-java-")
            .tempdir()
            .map_err(|_| "无法创建 Java 启动临时目录")?;
        match self {
            Self::Argfile => {
                let path = dir.path().join("classpath.args");
                fs::write(&path, argfile(cp)).map_err(|_| "无法生成 @argfile")?;
                let mut arg = std::ffi::OsString::from("@");
                arg.push(path);
                cmd.arg(arg);
            }
            Self::Manifest => {
                let path = dir.path().join("classpath.jar");
                manifest_jar(&path, cp)
                    .map_err(|_| "无法生成 JAR manifest，请检查运行类路径和临时目录")?;
                cmd.arg("-cp").arg(path);
            }
            _ => return Err("命令行模式未解析"),
        }
        Ok(Some(dir))
    }

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Manifest => "启动 Java · JAR manifest",
            Self::Argfile => "启动 Java · @argfile",
            _ => "启动 Java · 直接传递类路径",
        }
    }
}

fn argfile(cp: &str) -> String {
    let mut out = String::from("-cp \"");
    for c in cp.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ => out.push(c),
        }
    }
    out.push_str("\"\n");
    out
}

fn manifest_jar(file: &Path, cp: &str) -> std::io::Result<()> {
    let mut urls = Vec::new();
    for path in env::split_paths(cp) {
        let url = if path.is_dir() {
            Url::from_directory_path(&path)
        } else {
            Url::from_file_path(&path)
        }
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        urls.push(url.to_string());
    }
    let mut jar = ZipWriter::new(fs::File::create(file)?);
    jar.start_file(
        "META-INF/MANIFEST.MF",
        SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
    )?;
    jar.write_all(b"Manifest-Version: 1.0\r\n")?;
    // At most 72 bytes per line, including the continuation space.
    let header = format!("Class-Path: {}", urls.join(" "));
    for (i, chunk) in header.as_bytes().chunks(71).enumerate() {
        if i > 0 {
            jar.write_all(b" ")?;
        }
        jar.write_all(chunk)?;
        jar.write_all(b"\r\n")?;
    }
    jar.write_all(b"\r\n")?;
    jar.finish()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn selects_by_actual_jdk_and_preserves_explicit_choice() {
        for (major, expected) in [
            (None, Mode::Manifest),
            (Some(8), Mode::Manifest),
            (Some(9), Mode::Argfile),
            (Some(21), Mode::Argfile),
        ] {
            assert_eq!(Mode::Auto.resolve(major), Ok(expected));
            assert_eq!(Mode::None.resolve(major), Ok(Mode::None));
            assert_eq!(Mode::Manifest.resolve(major), Ok(Mode::Manifest));
        }
        assert!(Mode::Argfile.resolve(Some(8)).is_err());
        assert_eq!(Mode::idea("ARGS_FILE"), Mode::Argfile);
        assert_eq!(Mode::idea("CLASSPATH_FILE"), Mode::Auto);
        assert!(serde_json::from_str::<Mode>("\"unknown\"").is_err());
    }

    #[test]
    fn quotes_launch_file_and_cleans_up() {
        assert_eq!(
            argfile("c:\\foo bar#1\t\"\n"),
            "-cp \"c:\\\\foo bar#1\\t\\\"\\n\"\n"
        );
        let mut cmd = Command::new("java");
        let temp = Mode::Argfile.attach(&mut cmd, "example").unwrap().unwrap();
        let file = temp.path().join("classpath.args");
        assert_eq!(fs::read_to_string(&file).unwrap(), "-cp \"example\"\n");
        drop(temp);
        assert!(!file.exists());
    }

    #[test]
    fn manifest_folds_and_escapes_directory_and_jar_urls() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("demo #中文%");
        fs::create_dir(&dir).unwrap();
        let dep = dir.join("lib one.jar");
        let cp = env::join_paths([&dir, &dep]).unwrap();
        let mut cmd = Command::new("java");
        let temp = Mode::Manifest
            .attach(&mut cmd, cp.to_str().unwrap())
            .unwrap()
            .unwrap();
        let mut jar =
            zip::ZipArchive::new(fs::File::open(temp.path().join("classpath.jar")).unwrap())
                .unwrap();
        let mut data = String::new();
        jar.by_name("META-INF/MANIFEST.MF")
            .unwrap()
            .read_to_string(&mut data)
            .unwrap();
        assert!(data.lines().all(|line| line.len() <= 72));
        let header = data.replace("\r\n ", "");
        assert!(header.contains("%20%23"));
        assert!(header.contains("%25/ file:"));
        assert!(header.ends_with("lib%20one.jar\r\n\r\n"));
    }
}
