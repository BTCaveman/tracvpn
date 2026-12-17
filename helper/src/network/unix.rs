use std::ffi::CStr;
use std::fs;
use std::io::{self, Write};
use std::net::Ipv4Addr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use super::StartError;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(target_os = "macos")]
pub use macos::*;

fn interface_with_source(source: Ipv4Addr) -> io::Result<String> {
    let mut names = ipv4_interfaces()?
        .into_iter()
        .filter_map(|(name, address)| (address == source).then_some(name));
    let name = names.next().ok_or_else(|| {
        crate::error("The bypass source is not assigned to a non-tunnel IPv4 interface.")
    })?;
    if names.next().is_some() {
        return Err(crate::error("The bypass source interface is not suitable."));
    }
    Ok(name)
}

fn ipv4_interfaces() -> io::Result<Vec<(String, Ipv4Addr)>> {
    struct Interfaces(*mut libc::ifaddrs);
    impl Drop for Interfaces {
        fn drop(&mut self) {
            unsafe { libc::freeifaddrs(self.0) };
        }
    }

    let mut list = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } == -1 {
        return Err(io::Error::last_os_error());
    }
    let list = Interfaces(list);
    let mut next = list.0;
    let mut found = Vec::new();
    while let Some(entry) = unsafe { next.as_ref() } {
        next = entry.ifa_next;
        let disallowed = (libc::IFF_LOOPBACK | libc::IFF_POINTOPOINT) as u32;
        if entry.ifa_flags & libc::IFF_UP as u32 == 0 || entry.ifa_flags & disallowed != 0 {
            continue;
        }
        let Some(address) = (unsafe { entry.ifa_addr.as_ref() }) else {
            continue;
        };
        if address.sa_family as i32 != libc::AF_INET {
            continue;
        }
        let address = unsafe { &*entry.ifa_addr.cast::<libc::sockaddr_in>() };
        if let Ok(name) = unsafe { CStr::from_ptr(entry.ifa_name) }.to_str()
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
            && !name.starts_with("utun")
            && name != "TracVPN"
        {
            found.push((
                name.to_owned(),
                Ipv4Addr::from(address.sin_addr.s_addr.to_ne_bytes()),
            ));
        }
    }
    Ok(found)
}

fn run(program: &Path, args: &[&str], input: Option<&[u8]>) -> io::Result<Output> {
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LC_ALL", "C");
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(input) = input {
        let mut child = command.stdin(Stdio::piped()).spawn()?;
        child.stdin.take().unwrap().write_all(input)?;
        child.wait_with_output()
    } else {
        command.stdin(Stdio::null()).output()
    }
}

fn success(output: Output) -> io::Result<Output> {
    if output.status.success() {
        Ok(output)
    } else {
        Err(crate::error(
            String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        ))
    }
}

fn write_journal(directory: &Path, path: &Path, contents: &[u8]) -> io::Result<()> {
    let temp = directory.join("journal.tmp");
    let mut file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&temp)?;
    file.write_all(contents)?;
    file.sync_all()?;
    fs::rename(temp, path)?;
    fs::File::open(directory)?.sync_all()
}

fn invalid_source(_: io::Error) -> StartError {
    StartError {
        code: "invalid_bypass_source",
        message: "The bypass source is not assigned to a suitable non-tunnel IPv4 interface.",
        event: "bypass source not found",
    }
}

fn setup_error(event: &'static str) -> StartError {
    StartError {
        code: "setup_failed",
        message: "The system could not complete tunnel setup.",
        event,
    }
}
