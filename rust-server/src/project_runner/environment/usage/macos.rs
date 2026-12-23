use super::Occupant;
use std::{fs::File, io, os::fd::AsRawFd, path::Path};
use tokio::process::Command;

pub(super) async fn inspect(directory: &Path) -> io::Result<Vec<Occupant>> {
    // macOS lsof +D may exit 1 for partially matched search entries. Keep a
    // known open descriptor in the result, so a failed/empty scan cannot pass.
    let probe = File::open(directory)?;
    let result = Command::new("/usr/sbin/lsof")
        .env_clear()
        .args(["-nP", "-l", "+c", "0", "-R", "-FpcfR", "+D"])
        .arg(directory)
        .kill_on_drop(true)
        .output()
        .await?;
    let busy = parse(&result.stdout, std::process::id(), probe.as_raw_fd())?;
    // Report known holders even if another part of the scan failed.
    if busy.is_empty()
        && (!matches!(result.status.code(), Some(0 | 1)) || !result.stderr.is_empty())
    {
        return Err(io::Error::other("incomplete lsof result"));
    }
    Ok(busy)
}

fn parse(data: &[u8], own_pid: u32, probe_fd: i32) -> io::Result<Vec<Occupant>> {
    let mut found_probe = false;
    let mut holders = Vec::new();
    let mut pid = 0;
    let mut parent = None;
    let mut name = "";
    let mut reported = false;
    let output = String::from_utf8_lossy(data);
    for line in output.lines() {
        if let Some(value) = line.strip_prefix('p') {
            pid = value
                .parse::<u32>()
                .map_err(|_| io::ErrorKind::InvalidData)?;
            name = "";
            parent = None;
            reported = false;
        } else if let Some(value) = line.strip_prefix('R') {
            parent = value.parse::<i32>().ok().filter(|p| *p > 1);
        } else if let Some(value) = line.strip_prefix('c') {
            name = value;
        } else if let Some(value) = line.strip_prefix('f') {
            if pid == own_pid && value.parse::<i32>() == Ok(probe_fd) {
                found_probe = true;
            } else if !reported && pid != 0 {
                let mut label = name.to_owned();
                if matches!(name, "java" | "javac" | "mvn") {
                    if let Some(program) = parent.and_then(process_name) {
                        label = format!("由 {program} 启动的 {name}");
                    }
                }
                holders.push(Occupant { pid, name: label });
                reported = true;
            }
        } else {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    if !found_probe && holders.is_empty() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(holders)
}

// Only the parent process name is useful here. Never inspect its arguments.
fn process_name(pid: i32) -> Option<String> {
    let mut buf = [0u8; 128];
    // SAFETY: proc_name writes at most the supplied number of bytes into buf.
    let size = unsafe { libc::proc_name(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if size <= 0 {
        return None;
    }
    let name = String::from_utf8_lossy(buf.get(..size as usize)?);
    Some(name.trim_end_matches('\0').to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_probe_and_skips_only_its_own_descriptor() {
        assert!(parse(b"", 12, 7).is_err());
        assert!(parse(b"p12\ncserver\nf7\n", 12, 7).unwrap().is_empty());
        let busy = parse(b"p12\ncserver\nf7\nf9\np44\ncjava\nftxt\nf10\n", 12, 7).unwrap();
        assert_eq!(busy.len(), 2);
        assert_eq!(busy[0].pid, 12);
        assert_eq!(busy[1].pid, 44);
        assert_eq!(busy[1].name, "java");
    }
}
