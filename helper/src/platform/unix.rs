use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use serde_json::Value;
use tokio::net::{UnixListener, UnixStream};
use tokio::signal::unix::{SignalKind, signal};
use tun2proxy::CancellationToken;

use crate::{error, network, protocol, runtime, service};

pub type Owner = u32;
const SOCKET: &str = "/var/run/tracvpn-helper.sock";
const CREATED_EXE_PARENT: &str = "created-exe-parent";
const LEGACY_LOG: &str = "/var/log/tracvpn-helper";
#[cfg(target_os = "linux")]
const EXTERNAL_LOG: Option<&str> = None;
#[cfg(target_os = "macos")]
const EXTERNAL_LOG: Option<&str> = Some(LEGACY_LOG);
#[cfg(target_os = "linux")]
const STATE: &str = "/var/lib/tracvpn-helper";
#[cfg(target_os = "linux")]
const EXE: &str = "/usr/local/libexec/tracvpn-helper";
#[cfg(target_os = "linux")]
const REGISTRATION: &str = "/etc/systemd/system/tracvpn-helper.service";
#[cfg(target_os = "linux")]
const LABEL: &str = "tracvpn-helper.service";
#[cfg(target_os = "linux")]
const DEFINITION: &str = "[Unit]\nDescription=TracVPN Network Helper\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=/usr/local/libexec/tracvpn-helper service\nRestart=on-failure\nRestartSec=2\nUMask=0077\n\n[Install]\nWantedBy=multi-user.target\n";
#[cfg(target_os = "macos")]
const STATE: &str = "/Library/Application Support/TracVPN Helper";
#[cfg(target_os = "macos")]
const EXE: &str = "/Library/PrivilegedHelperTools/tracvpn-helper";
#[cfg(target_os = "macos")]
const REGISTRATION: &str = "/Library/LaunchDaemons/network.tracvpn.helper.plist";
#[cfg(target_os = "macos")]
const LABEL: &str = "system/network.tracvpn.helper";
#[cfg(target_os = "macos")]
const DEFINITION: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>network.tracvpn.helper</string>
<key>ProgramArguments</key><array><string>/Library/PrivilegedHelperTools/tracvpn-helper</string><string>service</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
"#;

pub fn parse_owner(value: &str) -> io::Result<Owner> {
    let uid: u32 = value
        .parse()
        .map_err(|_| error("Use a decimal Unix user ID."))?;
    if uid == u32::MAX || uid.to_string() != value {
        return Err(error("Use a canonical decimal Unix user ID."));
    }
    Ok(uid)
}

fn root() -> io::Result<()> {
    if unsafe { libc::geteuid() } == 0 {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Root privileges are required.",
        ))
    }
}

fn shell_quote(string: &str) -> String {
    format!("'{}'", string.replace('\'', "'\\''"))
}

// What the macOS password dialog says (otherwise it only names "osascript"). Plain ASCII, no quotes: it is embedded
// in an AppleScript string literal.
#[cfg(target_os = "macos")]
const MACOS_INSTALL_PROMPT: &str = "TracVPN wants to install its network helper. It creates a virtual network adapter so Everything mode can send all of this Mac's traffic through TracVPN. Remove it any time in TracVPN.";
#[cfg(target_os = "macos")]
const MACOS_UNINSTALL_PROMPT: &str = "TracVPN wants to remove its network helper (the virtual network adapter for Everything mode).";

pub fn elevate(owner: Option<&Owner>) -> io::Result<u8> {
    let exe = std::env::current_exe()?;
    let command = owner.map_or_else(
        || vec!["uninstall".into()],
        |owner| vec!["install".into(), "--owner".into(), owner.to_string()],
    );
    let shell_exe = shell_quote(
        exe.to_str()
            .ok_or_else(|| error("The helper path is not UTF-8."))?,
    );
    let command_line = format!("{shell_exe} {}", command.join(" "));
    // A helper that is already installed is replaced under the same prompt (update), not refused.
    #[cfg(target_os = "macos")]
    let command_line = if owner.is_some() && already_installed() {
        format!("{shell_exe} uninstall && {command_line}")
    } else {
        command_line
    };
    #[cfg(target_os = "macos")]
    let status = {
        let quoted = command_line
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('\n', "\\n")
            .replace('\r', "\\r");
        Command::new("/usr/bin/osascript")
            .args([
                "-e",
                &format!("do shell script \"{quoted}\" with prompt \"{}\" with administrator privileges", if owner.is_some() { MACOS_INSTALL_PROMPT } else { MACOS_UNINSTALL_PROMPT }),
            ])
            .status()?
    };
    #[cfg(target_os = "linux")]
    let status = {
        if let Some(pkexec) = ["/usr/bin/pkexec", "/bin/pkexec"]
            .into_iter()
            .find(|path| Path::new(path).is_file())
        {
            Command::new(pkexec).arg(exe).args(command).status()?
        } else {
            println!("sudo -- {command_line}");
            return Ok(3);
        }
    };
    Ok(status
        .code()
        .and_then(|code| u8::try_from(code).ok())
        .unwrap_or(1))
}

#[cfg(target_os = "macos")]
fn already_installed() -> bool {
    [EXE, REGISTRATION]
        .iter()
        .any(|path| fs::symlink_metadata(path).is_ok())
}

fn trusted_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
        return Err(error(format!(
            "{} is not a root-controlled directory.",
            path.display()
        )));
    }
    Ok(())
}

fn write_new(path: &Path, mode: u32, contents: &[u8]) -> io::Result<()> {
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(mode)
        .open(path)?;
    file.set_permissions(fs::Permissions::from_mode(mode))?;
    file.write_all(contents)?;
    file.sync_all()
}

fn command(program: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LC_ALL", "C");
    command.stdin(Stdio::null());
    command
}

#[cfg(target_os = "linux")]
fn manager(args: &[&str]) -> io::Result<Output> {
    command("/usr/bin/systemctl").args(args).output()
}

#[cfg(target_os = "macos")]
fn manager(args: &[&str]) -> io::Result<Output> {
    command("/bin/launchctl").args(args).output()
}

fn service_command(args: &[&str]) -> io::Result<()> {
    let output = manager(args)?;
    if output.status.success() {
        Ok(())
    } else {
        Err(error(format!(
            "Service manager {} failed: {}",
            args[0],
            String::from_utf8_lossy(&output.stderr).trim()
        )))
    }
}

pub fn registration_status() -> io::Result<(bool, bool)> {
    let installed = Path::new(REGISTRATION).try_exists()? && Path::new(EXE).try_exists()?;
    if !installed {
        return Ok((false, false));
    }
    #[cfg(target_os = "linux")]
    let running = manager(&["is-active", "--quiet", LABEL])?.status.success();
    #[cfg(target_os = "macos")]
    let running = {
        let output = manager(&["print", LABEL])?;
        output.status.success()
            && String::from_utf8_lossy(&output.stdout)
                .lines()
                .any(|line| line.trim() == "state = running")
    };
    Ok((true, running))
}

pub fn install(owner: &Owner) -> io::Result<()> {
    root()?;
    if unsafe { libc::getpwuid(*owner) }.is_null() {
        return Err(error("The owner UID does not resolve to a Unix user."));
    }
    let exe = Path::new(EXE);
    let state = Path::new(STATE);
    let log = EXTERNAL_LOG.map(Path::new);
    let registration = Path::new(REGISTRATION);
    for path in [exe, state, registration].into_iter().chain(log) {
        if fs::symlink_metadata(path).is_ok() {
            return Err(error(format!(
                "{} already exists. Uninstall the helper before reinstalling.",
                path.display()
            )));
        }
    }
    for path in [state, registration].into_iter().chain(log) {
        trusted_directory(path.parent().unwrap())?;
    }
    let contents = fs::read(std::env::current_exe()?)?;
    let exe_parent = exe.parent().unwrap();
    let made_exe_parent = if !exe_parent.try_exists()? {
        trusted_directory(exe_parent.parent().unwrap())?;
        fs::DirBuilder::new().mode(0o755).create(exe_parent)?;
        true
    } else {
        trusted_directory(exe_parent)?;
        false
    };
    let mut made_state = false;
    let mut made_log = false;
    let mut made_exe = false;
    let mut made_registration = false;
    let result = (|| {
        fs::DirBuilder::new().mode(0o700).create(state)?;
        made_state = true;
        if made_exe_parent {
            write_new(&state.join(CREATED_EXE_PARENT), 0o600, b"")?;
        }
        if let Some(log) = log {
            fs::DirBuilder::new().mode(0o700).create(log)?;
            made_log = true;
        }
        write_new(&state.join("owner"), 0o600, owner.to_string().as_bytes())?;
        made_exe = true;
        write_new(exe, 0o755, &contents)?;
        made_registration = true;
        write_new(registration, 0o644, DEFINITION.as_bytes())?;
        #[cfg(target_os = "linux")]
        {
            service_command(&["daemon-reload"])?;
            service_command(&["enable", "--now", LABEL])?;
        }
        #[cfg(target_os = "macos")]
        service_command(&["bootstrap", "system", REGISTRATION])?;
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        while std::time::Instant::now() < deadline {
            if runtime()?
                .block_on(request(
                    serde_json::json!({"op":"version"}),
                    Duration::from_millis(500),
                ))
                .is_ok()
            {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        Err(error("The service did not open its local IPC socket."))
    })();
    if result.is_err() {
        if made_registration {
            #[cfg(target_os = "linux")]
            let _ = service_command(&["disable", "--now", LABEL]);
            #[cfg(target_os = "macos")]
            let _ = service_command(&["bootout", LABEL]);
            let _ = fs::remove_file(registration);
            #[cfg(target_os = "linux")]
            let _ = service_command(&["daemon-reload"]);
        }
        if made_exe {
            let _ = fs::remove_file(exe);
        }
        if made_state {
            let _ = fs::remove_dir_all(state);
        }
        if let Some(log) = log.filter(|_| made_log) {
            let _ = fs::remove_dir_all(log);
        }
        if made_exe_parent {
            let _ = fs::remove_dir(exe_parent);
        }
    }
    result
}

pub fn uninstall() -> io::Result<()> {
    root()?;
    let state = Path::new(STATE);
    if Path::new(REGISTRATION).try_exists()? {
        #[cfg(target_os = "linux")]
        service_command(&["disable", "--now", LABEL])?;
        #[cfg(target_os = "macos")]
        if manager(&["print", LABEL])?.status.success() {
            service_command(&["bootout", LABEL])?;
        }
    }
    let remove_exe_parent = if state.try_exists()? {
        trusted_directory(state)?;
        network::recover(state)?;
        state.join(CREATED_EXE_PARENT).try_exists()?
    } else {
        false
    };
    remove_if_present(|| fs::remove_file(REGISTRATION))?;
    #[cfg(target_os = "linux")]
    service_command(&["daemon-reload"])?;
    let exe = Path::new(EXE);
    remove_if_present(|| fs::remove_file(exe))?;
    if remove_exe_parent {
        remove_if_present(|| match fs::remove_dir(exe.parent().unwrap()) {
            Err(error) if error.kind() == io::ErrorKind::DirectoryNotEmpty => Ok(()),
            result => result,
        })?;
    }
    let legacy_log = Path::new(LEGACY_LOG);
    if EXTERNAL_LOG.is_some() || trusted_directory(legacy_log.parent().unwrap()).is_ok() {
        remove_if_present(|| fs::remove_dir_all(legacy_log))?;
    }
    remove_if_present(|| fs::remove_dir_all(state))
}

fn remove_if_present(remove: impl FnOnce() -> io::Result<()>) -> io::Result<()> {
    match remove() {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub fn run_service() -> io::Result<()> {
    root()?;
    if fs::canonicalize(std::env::current_exe()?)? != fs::canonicalize(EXE)? {
        return Err(error(
            "The service must run from its installed system copy.",
        ));
    }
    let directory = Path::new(STATE);
    trusted_directory(directory)?;
    let owner = parse_owner(fs::read_to_string(directory.join("owner"))?.trim())?;
    unsafe { libc::umask(0o077) };
    runtime()?.block_on(async {
        let stop = CancellationToken::new();
        let signals = stop.clone();
        let mut term = signal(SignalKind::terminate())?;
        let mut interrupt = signal(SignalKind::interrupt())?;
        tokio::spawn(async move {
            tokio::select! {
                _ = term.recv() => {},
                _ = interrupt.recv() => {},
            }
            signals.cancel();
        });
        service::run(
            directory.into(),
            EXTERNAL_LOG.map_or(directory, Path::new).join("helper.log"),
            owner,
            stop,
            || Ok(()),
            || {},
        )
        .await
    })
}

pub struct Listener {
    inner: UnixListener,
    owner: Owner,
}

impl Listener {
    pub fn bind(owner: &Owner) -> io::Result<Self> {
        match fs::symlink_metadata(SOCKET) {
            Ok(metadata) if metadata.file_type().is_socket() && matches!(metadata.uid(), 0) => {
                if std::os::unix::net::UnixStream::connect(SOCKET).is_ok() {
                    return Err(io::Error::new(
                        io::ErrorKind::AddrInUse,
                        "The helper socket is active.",
                    ));
                }
                fs::remove_file(SOCKET)?;
            }
            Ok(metadata) if metadata.file_type().is_socket() && metadata.uid() == *owner => {
                if std::os::unix::net::UnixStream::connect(SOCKET).is_ok() {
                    return Err(io::Error::new(
                        io::ErrorKind::AddrInUse,
                        "The helper socket is active.",
                    ));
                }
                fs::remove_file(SOCKET)?;
            }
            Ok(_) => return Err(error("The expected socket path is occupied.")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let listener = Self {
            inner: UnixListener::bind(SOCKET)?,
            owner: *owner,
        };
        fs::set_permissions(SOCKET, fs::Permissions::from_mode(0o600))?;
        if unsafe { libc::lchown(c"/var/run/tracvpn-helper.sock".as_ptr(), *owner, 0) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(listener)
    }

    pub async fn accept(&self) -> io::Result<UnixStream> {
        loop {
            let (stream, _) = self.inner.accept().await?;
            if stream
                .peer_cred()
                .is_ok_and(|peer| peer.uid() == 0 || peer.uid() == self.owner)
            {
                return Ok(stream);
            }
        }
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = fs::remove_file(SOCKET);
    }
}

pub async fn request(value: Value, deadline: Duration) -> io::Result<Value> {
    tokio::time::timeout(deadline, async {
        let mut socket = UnixStream::connect(SOCKET).await?;
        protocol::write_frame(&mut socket, &value).await?;
        let frame = protocol::read_frame(&mut socket).await?;
        Ok(serde_json::from_slice(&frame)?)
    })
    .await
    .map_err(io::Error::from)?
}
