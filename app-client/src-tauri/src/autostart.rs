// Only register on explicit opt-in. Read the OS registration on each check so
// removing the entry or moving the executable is reflected in the menu.
#[cfg(any(target_os = "macos", windows))]
pub use platform::{enabled, set};

#[cfg(target_os = "macos")]
mod platform {
    use std::fs;
    use std::io::{self, Write};
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::{Path, PathBuf};

    const LABEL: &str = if crate::DEBUG_CHANNEL {
        "local.supertoolbox.debug"
    } else {
        "local.supertoolbox"
    };

    fn agent() -> Result<PathBuf, String> {
        agent_for(LABEL)
    }

    fn agent_for(label: &str) -> Result<PathBuf, String> {
        let home = std::env::home_dir()
            .filter(|p| p.is_absolute())
            .ok_or("无法获取用户主目录")?;
        Ok(home
            .join("Library/LaunchAgents")
            .join(format!("{label}.plist")))
    }

    fn plist(exe: &Path) -> Result<String, String> {
        let path = exe
            .to_str()
            .ok_or("应用路径不是有效的 UTF-8")?
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('\r', "&#13;");
        Ok(format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>{LABEL}</string>
    <key>ProgramArguments</key>
    <array><string>{path}</string><string>--background</string></array>
    <key>RunAtLoad</key><true/>
</dict>
</plist>
"#
        ))
    }

    fn registered(file: &Path, exe: &Path) -> Result<bool, String> {
        match fs::read(file) {
            Ok(bytes) => Ok(bytes == plist(exe)?.as_bytes()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.to_string()),
        }
    }

    fn update(file: &Path, exe: Option<&Path>) -> Result<(), String> {
        let Some(exe) = exe else {
            return match fs::remove_file(file) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e.to_string()),
                _ => Ok(()),
            };
        };
        let xml = plist(exe)?;
        fs::create_dir_all(file.parent().ok_or("无效的登录项路径")?).map_err(|e| e.to_string())?;
        // Publish a complete file for the next login. Loading it now would
        // start a second instance while the user is toggling the menu.
        let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        let result = output
            .write_all(xml.as_bytes())
            .and_then(|_| fs::rename(&tmp, file));
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result.map_err(|e| e.to_string())
    }

    pub fn enabled() -> Result<bool, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        Ok(registered(&agent()?, &exe)? || legacy(&exe)?.is_some())
    }

    // A 1.0.0 login item remains usable after an in-place application upgrade.
    fn legacy(exe: &Path) -> Result<Option<PathBuf>, String> {
        let old = super_toolbox_server::desktop_migration::legacy_id(crate::DEBUG_CHANNEL);
        let file = agent_for(old)?;
        if !file.try_exists().map_err(|e| e.to_string())? { return Ok(None); }
        let expected = plist(exe)?.replacen(LABEL, old, 1);
        Ok((fs::read(&file).map_err(|e| e.to_string())? == expected.as_bytes()).then_some(file))
    }

    pub fn set(enabled: bool) -> Result<(), String> {
        let exe = enabled
            .then(std::env::current_exe)
            .transpose()
            .map_err(|e| e.to_string())?;
        if let Some(file) = legacy(&std::env::current_exe().map_err(|e| e.to_string())?)? {
            if enabled { return Ok(()); }
            update(&file, None)?;
        }
        update(&agent()?, exe.as_deref())
    }

    #[test]
    fn isolated_login_agent() {
        let dir = std::env::temp_dir().join(format!("super-toolbox-agent-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let file = dir.join("test.plist");
        let exe = Path::new("/Applications/工具 & <Tools>.app/Contents/MacOS/super-toolbox");
        assert!(!registered(&file, exe).unwrap());
        update(&file, Some(exe)).unwrap();
        assert!(registered(&file, exe).unwrap());
        assert!(!registered(&file, Path::new("/moved")).unwrap());
        let read = |key: &str| {
            let output = std::process::Command::new("/usr/bin/plutil")
                .args(["-extract", key, "raw", "-n"])
                .arg(&file)
                .output()
                .unwrap();
            assert!(output.status.success());
            String::from_utf8(output.stdout).unwrap()
        };
        assert_eq!(read("Label"), LABEL);
        assert_eq!(read("ProgramArguments.0"), exe.to_str().unwrap());
        assert_eq!(read("ProgramArguments.1"), "--background");
        assert_eq!(read("RunAtLoad"), "true");
        update(&file, None).unwrap();
        update(&file, None).unwrap();
        assert!(!registered(&file, exe).unwrap());
        fs::remove_dir(dir).unwrap();
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::OsString;
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::Command;

    // Keep path data out of the PowerShell source, including quotes and
    // metacharacters. Use .NET to read Unicode values without console encoding.
    const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$root = [Microsoft.Win32.Registry]::CurrentUser
$path = 'Software\Microsoft\Windows\CurrentVersion\Run'
$name = $env:SUPER_TOOLBOX_LOGIN_NAME
switch ($env:SUPER_TOOLBOX_LOGIN_ACTION) {
    'enable' {
        if ($env:SUPER_TOOLBOX_LOGIN_COMMAND.Length -gt 260) { throw 'Run command exceeds 260 characters' }
        $root.CreateSubKey($path).SetValue($name, $env:SUPER_TOOLBOX_LOGIN_COMMAND, 'String')
    }
    'disable' {
        $key = $root.OpenSubKey($path, $true)
        if ($key) { $key.DeleteValue($name, $false) }
    }
    'query' {
        $key = $root.OpenSubKey($path)
        if ($key -and ($key.GetValue($name) -eq $env:SUPER_TOOLBOX_LOGIN_COMMAND)) { exit 10 }
    }
}
exit 0
"#;

    fn run(action: &str) -> Result<bool, String> {
        let shell = PathBuf::from(std::env::var_os("SystemRoot").ok_or("找不到 Windows 系统目录")?)
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let mut command = OsString::from("\"");
        command.push(std::env::current_exe().map_err(|e| e.to_string())?);
        command.push("\" --background");
        let output = Command::new(shell)
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
            .env("SUPER_TOOLBOX_LOGIN_NAME", crate::APP_NAME)
            .env("SUPER_TOOLBOX_LOGIN_ACTION", action)
            .env("SUPER_TOOLBOX_LOGIN_COMMAND", command)
            .output()
            .map_err(|e| e.to_string())?;
        match output.status.code() {
            Some(10) if action == "query" => Ok(true),
            Some(0) => Ok(false),
            _ => Err(format!(
                "无法访问 Windows 登录项: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            )),
        }
    }

    pub fn enabled() -> Result<bool, String> {
        run("query")
    }

    pub fn set(enabled: bool) -> Result<(), String> {
        run(if enabled { "enable" } else { "disable" }).map(|_| ())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn enabled() -> Result<bool, String> {
    Ok(false)
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn set(_: bool) -> Result<(), String> {
    Err("当前平台不支持登录启动".into())
}
