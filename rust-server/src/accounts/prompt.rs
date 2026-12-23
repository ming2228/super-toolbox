use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::rand::{SecureRandom, SystemRandom};
use std::io::{self, Write};
use zeroize::Zeroizing;

fn read_hidden(label: &str) -> Result<Zeroizing<String>, String> {
    let value = Zeroizing::new(
        rpassword::prompt_password(label).map_err(|e| format!("读取 root 密码失败：{e}"))?,
    );
    if value.is_empty() {
        return Err("已取消 root 初始化".into());
    }
    Ok(value)
}

pub(super) fn prompt() -> Result<(Zeroizing<String>, bool), String> {
    eprintln!("首次初始化 root 账户\n1. 随机生成密码\n2. 手动设置密码\n0. 取消并退出");
    loop {
        eprint!("请选择 [1/2/0]：");
        io::stderr().flush().map_err(|e| e.to_string())?;
        let mut choice = String::new();
        if io::stdin()
            .read_line(&mut choice)
            .map_err(|e| e.to_string())?
            == 0
        {
            return Err("输入已结束，已取消 root 初始化".into());
        }
        match choice.trim() {
            "1" => {
                let mut bytes = Zeroizing::new([0u8; 18]);
                SystemRandom::new()
                    .fill(bytes.as_mut())
                    .map_err(|_| "无法生成随机密码")?;
                return Ok((
                    Zeroizing::new(URL_SAFE_NO_PAD.encode(bytes.as_slice())),
                    true,
                ));
            }
            "2" => break,
            "0" => return Err("已取消 root 初始化".into()),
            _ => eprintln!("请输入 1、2 或 0。"),
        }
    }

    eprintln!("密码须为 8–128 个字符，不能包含空白字符。输入时不显示密码，直接回车取消。");
    loop {
        let password = read_hidden("请输入 root 密码：")?;
        if let Err(message) = super::validate_password(&password) {
            eprintln!("{message}");
            continue;
        }
        if password == read_hidden("请再次输入 root 密码：")? {
            return Ok((password, false));
        }
        eprintln!("两次输入的密码不一致，请重新设置。");
    }
}
