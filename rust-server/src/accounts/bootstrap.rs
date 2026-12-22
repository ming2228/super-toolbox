use super::{err, password, prompt, set_password, validate_password, Key};
use rusqlite::{Connection, TransactionBehavior};
use std::{
    ffi::OsString,
    fs::File,
    io::{self, IsTerminal, Read},
};
use zeroize::Zeroizing;

pub(crate) type InitialPassword = (Zeroizing<String>, bool);

pub(crate) fn read(
    value: Option<OsString>,
    file: Option<OsString>,
) -> Result<InitialPassword, String> {
    let password = match (value, file) {
        (Some(_), Some(_)) => return Err("SUPER_TOOLBOX_ROOT_PASSWORD 和 SUPER_TOOLBOX_ROOT_PASSWORD_FILE 只能设置一个".into()),
        (Some(value), None) => Zeroizing::new(value.into_string().map_err(|_| "初始密码必须为有效 UTF-8")?),
        (None, Some(path)) => {
            let file = File::open(path).map_err(|e| format!("无法打开初始密码文件，{e}"))?;
            if !file.metadata().map_err(err)?.is_file() {
                return Err("初始密码文件必须为普通文件".into());
            }
            let mut value = Zeroizing::new(String::new());
            // At most 128 four-byte characters. Never trim a trailing newline.
            file.take(513).read_to_string(&mut value).map_err(|e| format!("无法读取 UTF-8 初始密码文件，{e}"))?;
            value
        }
        (None, None) if io::stdin().is_terminal() && io::stderr().is_terminal() => return prompt::prompt(),
        (None, None) => return Err("首次启动需要交互终端，或设置 SUPER_TOOLBOX_ROOT_PASSWORD_FILE 或 SUPER_TOOLBOX_ROOT_PASSWORD".into()),
    };
    validate_password(&password)?;
    Ok((password, false))
}

pub(super) fn initialize(
    db: &mut Connection,
    master: &Key,
    source: impl FnOnce() -> Result<InitialPassword, String>,
) -> Result<(), String> {
    let (value, generated) = source()?;
    validate_password(&value)?;
    // Another process may have finished setup while the terminal was waiting.
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    if password(&tx, "root")?.is_some() {
        return Err("root 已初始化，请重新启动服务".into());
    }
    set_password(&tx, master, "root", &value)?;
    tx.commit().map_err(err)?;
    eprintln!("root 账号初始化成功。");
    if generated {
        eprintln!(
            "随机密码仅显示一次，请妥善保存。\nroot 密码：{}",
            value.as_str()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_password_sources_are_exact_and_exclusive() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("password");
        let file = || Some(path.as_os_str().to_owned());
        assert!(read(None, file()).is_err());
        assert!(read(Some("test-pass".into()), file()).is_err());
        for bad in [
            "",
            "short",
            "long pass",
            "trailing\n",
            "test\tpass",
            "\u{FEFF}password",
        ] {
            std::fs::write(&path, bad).unwrap();
            assert!(read(None, file()).is_err());
            assert!(read(Some(bad.into()), None).is_err());
        }
        std::fs::write(&path, "测试密码1234").unwrap();
        let (value, random) = read(None, file()).unwrap();
        assert!(!random);
        assert_eq!(value.as_str(), "测试密码1234");
        assert!(read(Some("a".repeat(129).into()), None).is_err());
        assert!(read(Some("🔑".repeat(128).into()), None).is_ok());
    }
}
