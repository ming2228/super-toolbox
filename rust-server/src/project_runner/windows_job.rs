use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr;
use tokio::process::Child;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

/// Keep the only job handle in the server so Windows cleans up even on a crash.
pub(super) fn attach(child: &Child) -> io::Result<impl Send> {
    let process = child
        .raw_handle()
        .ok_or_else(|| io::Error::other("子进程已退出"))?;
    // SAFETY: Null attributes create a non-inheritable handle. The unnamed job
    // is newly created, and ownership transfers to OwnedHandle exactly once.
    let raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: Both handles stay valid for these calls. The information class
    // matches the type and size of the borrowed limits buffer.
    unsafe {
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        if AssignProcessToJobObject(job.as_raw_handle(), process) == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(job)
}

#[cfg(test)]
#[tokio::test]
async fn closing_job_terminates_child() {
    use std::process::Stdio;
    use tokio::time::{timeout, Duration};

    let mut child = tokio::process::Command::new("cmd.exe")
        .args(["/D", "/Q", "/C", "set /p line= & exit /b 42"])
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    // Keep stdin open across wait() so only closing the job ends the read.
    let _stdin = child.stdin.take().unwrap();
    let job = attach(&child).unwrap();
    assert!(timeout(Duration::from_millis(150), child.wait()).await.is_err());
    drop(job);
    let status = timeout(Duration::from_secs(5), child.wait())
        .await
        .unwrap()
        .unwrap();
    // Kill-on-close can report zero. A normal completion always exits with 42.
    assert_ne!(status.code(), Some(42));
}
