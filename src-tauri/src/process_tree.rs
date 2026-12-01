use std::process::Command;

#[cfg(windows)]
pub(crate) fn configure(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(windows)]
pub(crate) struct Job {
    _handle: std::os::windows::io::OwnedHandle,
}

#[cfg(windows)]
impl Job {
    pub(crate) fn attach(child: &std::process::Child) -> std::io::Result<Self> {
        use std::{io, mem, os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle}, ptr};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        // The job owns the process tree and is closed on all exits, including panics.
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                mem::size_of_val(&limits) as u32,
            )
        };
        if configured == 0 || unsafe { AssignProcessToJobObject(handle.as_raw_handle(), child.as_raw_handle()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { _handle: handle })
    }
}

#[cfg(unix)]
pub(crate) fn configure(command: &mut Command) {
    use std::os::unix::process::CommandExt;

    command.process_group(0);
}

#[cfg(unix)]
pub(crate) fn descendant_groups(root: u32) -> Vec<i32> {
    use std::collections::BTreeSet;

    let root = root as i32;
    let mut groups = BTreeSet::from([root]);
    // Agents can create their own groups. Find them while the root process is still
    // alive and before its children can be reparented during shutdown.
    if let Ok(output) = Command::new("/bin/ps").args(["-axo", "pid=,ppid=,pgid="]).output() {
        if output.status.success() {
            let processes: Vec<_> = String::from_utf8_lossy(&output.stdout).lines().filter_map(|line| {
                let mut fields = line.split_whitespace().map(str::parse::<i32>);
                Some((fields.next()?.ok()?, fields.next()?.ok()?, fields.next()?.ok()?))
            }).collect();
            let mut descendants = BTreeSet::from([root]);
            loop {
                let mut changed = false;
                for &(pid, ppid, _) in &processes {
                    if descendants.contains(&ppid) {
                        changed |= descendants.insert(pid);
                    }
                }
                if !changed { break; }
            }
            for &(pid, _, group) in &processes {
                if descendants.contains(&pid) && descendants.contains(&group) {
                    groups.insert(group);
                }
            }
        }
    }
    groups.into_iter().filter(|group| *group > 1).collect()
}

#[cfg(unix)]
pub(crate) fn kill_groups(groups: &[i32]) {
    for &group in groups {
        // Only groups rooted in the spawned process tree are signaled.
        unsafe { libc::kill(-group, libc::SIGKILL); }
    }
}

#[cfg(windows)]
pub(crate) fn is_alive(pid: u32) -> bool {
    use std::{io, os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle}};
    use windows_sys::Win32::{
        Foundation::{ERROR_ACCESS_DENIED, WAIT_TIMEOUT},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };

    if pid == 0 { return false; }
    let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    if raw.is_null() {
        return io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED as i32);
    }
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

#[cfg(unix)]
pub(crate) fn is_alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false; };
    pid > 0 && (unsafe { libc::kill(pid, 0) } == 0
        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}

#[cfg(test)]
mod tests {
    #[test]
    fn detects_own_process_without_signaling_it() {
        assert!(super::is_alive(std::process::id()));
        assert!(!super::is_alive(0));
    }
}
