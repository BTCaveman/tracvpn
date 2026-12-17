use std::ffi::{OsStr, OsString, c_void};
use std::fs;
use std::io::{self, Read};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::MetadataExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions};
use tokio::sync::Mutex;
use tun2proxy::CancellationToken;
use windows_service::service::{
    Service, ServiceAccess, ServiceAction, ServiceActionType, ServiceControl, ServiceControlAccept,
    ServiceErrorControl, ServiceExitCode, ServiceFailureActions, ServiceFailureResetPeriod,
    ServiceInfo, ServiceStartType, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_PIPE_BUSY, ERROR_SERVICE_DOES_NOT_EXIST, LocalFree, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW,
};
use windows_sys::Win32::Security::{LookupAccountSidW, SECURITY_ATTRIBUTES, SidTypeUser};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, FILE_ATTRIBUTE_REPARSE_POINT, MOVEFILE_DELAY_UNTIL_REBOOT, MoveFileExW,
    SECURITY_IDENTIFICATION,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, GetExitCodeProcess, INFINITE, WaitForSingleObject,
};
use windows_sys::Win32::UI::Shell::{
    FOLDERID_ProgramFiles, FOLDERID_System, FOLDERID_Windows, IsUserAnAdmin,
    SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, SHGetKnownFolderPath, ShellExecuteExW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

use crate::{error, network, protocol, runtime, service};

const NAME: &str = "TracVpnHelper";
const PIPE: &str = r"\\.\pipe\tracvpn-helper";
const EXE: &str = "tracvpn-helper.exe";
const PRIVILEGED_DIR: &str = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";
const PRIVATE_DIR: &str = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

pub type Owner = String;

struct LocalAllocation(*mut c_void);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

fn directory(id: &windows_sys::core::GUID) -> io::Result<PathBuf> {
    let mut buffer = null_mut();
    let result = unsafe { SHGetKnownFolderPath(id, 0, null_mut(), &mut buffer) };
    if result < 0 {
        return Err(error(format!(
            "Cannot find a Windows system folder (HRESULT {result:#x})."
        )));
    }
    let mut length = 0;
    while unsafe { *buffer.add(length) } != 0 {
        length += 1;
    }
    let path = PathBuf::from(OsString::from_wide(unsafe {
        std::slice::from_raw_parts(buffer, length)
    }));
    unsafe { CoTaskMemFree(buffer.cast()) };
    Ok(path)
}

fn parent_directory() -> io::Result<PathBuf> {
    Ok(directory(&FOLDERID_ProgramFiles)?.join("TracVPN"))
}

fn install_directory() -> io::Result<PathBuf> {
    Ok(parent_directory()?.join("helper"))
}

fn log_directory() -> io::Result<PathBuf> {
    Ok(directory(&FOLDERID_Windows)?.join("Logs").join("TracVPN"))
}

pub fn parse_owner(value: &str) -> io::Result<Owner> {
    let account = if let Some(fields) = value.strip_prefix("S-1-5-21-") {
        fields.split('-').collect::<Vec<_>>()
    } else if let Some(fields) = value.strip_prefix("S-1-12-1-") {
        fields.split('-').collect::<Vec<_>>()
    } else {
        return Err(error("Use a Windows user account SID."));
    };
    if account.len() != 4
        || account.iter().any(|field| {
            field
                .parse::<u32>()
                .map_or(true, |number| number.to_string() != *field)
        })
    {
        return Err(error("Use a canonical Windows user account SID."));
    }
    Ok(value.to_owned())
}

fn check_account(owner: &Owner) -> io::Result<()> {
    let mut sid = null_mut();
    if unsafe { ConvertStringSidToSidW(wide(owner).as_ptr(), &mut sid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let sid = LocalAllocation(sid);
    let mut name = vec![0u16; 256];
    let mut domain = vec![0u16; 256];
    let mut name_len = name.len() as u32;
    let mut domain_len = domain.len() as u32;
    let mut kind = 0;
    if unsafe {
        LookupAccountSidW(
            null(),
            sid.0,
            name.as_mut_ptr(),
            &mut name_len,
            domain.as_mut_ptr(),
            &mut domain_len,
            &mut kind,
        )
    } == 0
        || kind != SidTypeUser
    {
        return Err(error(
            "The owner SID must resolve to a Windows user account.",
        ));
    }
    Ok(())
}

pub fn elevate(owner: Option<&Owner>) -> io::Result<u8> {
    let exe = wide(std::env::current_exe()?);
    let verb = wide("runas");
    let arguments = wide(owner.map_or_else(
        || "uninstall".to_owned(),
        |id| format!("install --owner {id}"),
    ));
    let mut request = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: verb.as_ptr(),
        lpFile: exe.as_ptr(),
        lpParameters: arguments.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    };
    if unsafe { ShellExecuteExW(&mut request) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if request.hProcess.is_null() {
        return Err(error("Windows did not return the elevated process handle."));
    }
    let mut code = 1;
    let finished = unsafe { WaitForSingleObject(request.hProcess, INFINITE) };
    let queried = unsafe { GetExitCodeProcess(request.hProcess, &mut code) };
    unsafe { CloseHandle(request.hProcess) };
    if finished != WAIT_OBJECT_0 || queried == 0 {
        return Err(error("Could not read the elevated process result."));
    }
    Ok(u8::try_from(code).unwrap_or(1))
}

fn administrator() -> io::Result<()> {
    if unsafe { IsUserAnAdmin() } == 0 {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Administrator privileges are required.",
        ))
    } else {
        Ok(())
    }
}

fn descriptor(sddl: &str) -> io::Result<LocalAllocation> {
    let mut pointer = null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide(sddl).as_ptr(),
            1,
            &mut pointer,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(LocalAllocation(pointer))
}

fn attributes(descriptor: &LocalAllocation) -> SECURITY_ATTRIBUTES {
    SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    }
}

fn create_directory(path: &Path, acl: &str) -> io::Result<()> {
    let descriptor = descriptor(acl)?;
    if unsafe { CreateDirectoryW(wide(path).as_ptr(), &attributes(&descriptor)) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn checked_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(error(
            "The helper directory is not a regular system directory.",
        ));
    }
    Ok(())
}

fn service_error(source: windows_service::Error) -> io::Error {
    match source {
        windows_service::Error::Winapi(error) => error,
        other => error(other.to_string()),
    }
}

fn open_service(access: ServiceAccess, manager: &ServiceManager) -> io::Result<Option<Service>> {
    match manager.open_service(NAME, access).map_err(service_error) {
        Ok(service) => Ok(Some(service)),
        Err(error) if error.raw_os_error() == Some(ERROR_SERVICE_DOES_NOT_EXIST as i32) => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn registration_status() -> io::Result<(bool, bool)> {
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .map_err(service_error)?;
    let Some(service) = open_service(ServiceAccess::QUERY_STATUS, &manager)? else {
        return Ok((false, false));
    };
    let status = service.query_status().map_err(service_error)?;
    Ok((true, status.current_state == ServiceState::Running))
}

fn wait_for(service: &Service, desired: ServiceState) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(75);
    loop {
        let status = service.query_status().map_err(service_error)?;
        if status.current_state == desired {
            return Ok(());
        }
        if status.current_state == ServiceState::Stopped || Instant::now() >= deadline {
            return Err(error(format!(
                "The Windows service did not reach {desired:?}."
            )));
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

pub fn install(owner: &Owner) -> io::Result<()> {
    administrator()?;
    check_account(owner)?;
    let source = std::env::current_exe()?;
    let dll = fs::read(source.with_file_name("wintun.dll"))?;
    let expected = if cfg!(target_arch = "aarch64") {
        "f7ba89005544be9d85231a9e0d5f23b2d15b3311667e2dad0debd344918a3f80"
    } else {
        "e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce"
    };
    if format!("{:x}", Sha256::digest(&dll)) != expected {
        return Err(error(
            "wintun.dll does not match the official Wintun 0.14.1 release for this architecture.",
        ));
    }
    let manager = ServiceManager::local_computer(
        None::<&str>,
        ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE,
    )
    .map_err(service_error)?;
    if open_service(ServiceAccess::QUERY_STATUS, &manager)?.is_some() {
        return Err(error(
            "The helper service is already registered. Uninstall it before reinstalling.",
        ));
    }
    let parent = parent_directory()?;
    let logs = log_directory()?;
    checked_directory(logs.parent().unwrap())?;
    create_directory(&parent, PRIVILEGED_DIR)?;
    let folder = parent.join("helper");
    let state = folder.join("state");
    let mut created_logs = false;
    let install = (|| {
        create_directory(&folder, PRIVILEGED_DIR)?;
        create_directory(&logs, PRIVATE_DIR)?;
        created_logs = true;
        create_directory(&state, PRIVATE_DIR)?;
        let executable_path = folder.join(EXE);
        fs::copy(source, &executable_path)?;
        fs::write(folder.join("wintun.dll"), dll)?;
        fs::write(state.join("owner"), owner)?;
        let handle = manager
            .create_service(
                &ServiceInfo {
                    name: NAME.into(),
                    display_name: "TracVPN Network Helper".into(),
                    service_type: ServiceType::OWN_PROCESS,
                    start_type: ServiceStartType::AutoStart,
                    error_control: ServiceErrorControl::Normal,
                    executable_path,
                    launch_arguments: vec!["service".into()],
                    dependencies: vec![],
                    account_name: None,
                    account_password: None,
                },
                ServiceAccess::START
                    | ServiceAccess::STOP
                    | ServiceAccess::QUERY_STATUS
                    | ServiceAccess::CHANGE_CONFIG
                    | ServiceAccess::DELETE,
            )
            .map_err(service_error)?;
        let started = (|| {
            handle
                .update_failure_actions(ServiceFailureActions {
                    reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(120)),
                    reboot_msg: None,
                    command: None,
                    actions: Some(vec![
                        ServiceAction {
                            action_type: ServiceActionType::Restart,
                            delay: Duration::from_secs(2),
                        },
                        ServiceAction {
                            action_type: ServiceActionType::None,
                            delay: Duration::ZERO,
                        },
                    ]),
                })
                .map_err(service_error)?;
            handle.start(&[] as &[&str]).map_err(service_error)?;
            wait_for(&handle, ServiceState::Running)
        })();
        if started.is_err() {
            if handle.stop().is_ok() {
                let _ = wait_for(&handle, ServiceState::Stopped);
            }
            let _ = handle.delete();
        }
        started
    })();
    if install.is_err() {
        if created_logs {
            let _ = fs::remove_dir_all(&logs);
        }
        let _ = fs::remove_dir_all(&folder);
        let _ = fs::remove_dir(&parent);
    }
    install
}

pub fn uninstall() -> io::Result<()> {
    administrator()?;
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .map_err(service_error)?;
    let folder = install_directory()?;
    let service = open_service(
        ServiceAccess::STOP | ServiceAccess::QUERY_STATUS | ServiceAccess::DELETE,
        &manager,
    )?;
    if let Some(handle) = &service {
        let status = handle.query_status().map_err(service_error)?;
        if status.current_state != ServiceState::Stopped {
            if status.current_state != ServiceState::StopPending {
                handle.stop().map_err(service_error)?;
            }
            wait_for(handle, ServiceState::Stopped)?;
        }
    }
    if folder.exists() {
        checked_directory(&parent_directory()?)?;
        checked_directory(&folder)?;
        checked_directory(&folder.join("state"))?;
        network::recover(&folder.join("state"))?;
        network::uninstall_driver(&folder.join("state"), &folder.join("wintun.dll"))?;
        let logs = log_directory()?;
        if logs.try_exists()? {
            checked_directory(&logs)?;
            fs::remove_dir_all(&logs)?;
        }
    }
    if let Some(handle) = service {
        handle.delete().map_err(service_error)?;
    }
    if folder.exists() {
        match fs::remove_dir_all(&folder) {
            Ok(()) => {}
            Err(error) if std::env::current_exe()?.starts_with(&folder) => {
                let exe = folder.join(EXE);
                if !exe.exists()
                    || unsafe {
                        MoveFileExW(wide(&exe).as_ptr(), null(), MOVEFILE_DELAY_UNTIL_REBOOT)
                    } == 0
                {
                    return Err(error);
                }
                for path in [&folder, &parent_directory()?] {
                    unsafe {
                        MoveFileExW(wide(path).as_ptr(), null(), MOVEFILE_DELAY_UNTIL_REBOOT)
                    };
                }
            }
            Err(error) => return Err(error),
        }
        let _ = fs::remove_dir(parent_directory()?);
    }
    Ok(())
}

windows_service::define_windows_service!(ffi_service_main, service_main);

pub fn run_service() -> io::Result<()> {
    let expected = fs::canonicalize(install_directory()?.join(EXE))?;
    if fs::canonicalize(std::env::current_exe()?)? != expected {
        return Err(error(
            "The service must run from its installed system copy.",
        ));
    }
    windows_service::service_dispatcher::start(NAME, ffi_service_main).map_err(service_error)
}

fn status(state: ServiceState, success: bool) -> ServiceStatus {
    let pending = matches!(
        state,
        ServiceState::StartPending | ServiceState::StopPending
    );
    ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: state,
        controls_accepted: if state == ServiceState::Running {
            ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN
        } else {
            ServiceControlAccept::empty()
        },
        exit_code: ServiceExitCode::Win32(u32::from(!success)),
        checkpoint: u32::from(pending),
        wait_hint: if pending {
            Duration::from_secs(75)
        } else {
            Duration::ZERO
        },
        process_id: None,
    }
}

fn service_main(_: Vec<OsString>) {
    let stop = CancellationToken::new();
    let stop_signal = stop.clone();
    let handle = match service_control_handler::register(NAME, move |event| match event {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            stop_signal.cancel();
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    }) {
        Ok(handle) => handle,
        Err(_) => return,
    };
    let result: io::Result<()> = (|| {
        handle
            .set_service_status(status(ServiceState::StartPending, true))
            .map_err(service_error)?;
        let state = install_directory()?.join("state");
        let owner = parse_owner(fs::read_to_string(state.join("owner"))?.trim())?;
        runtime()?.block_on(service::run(
            state,
            log_directory()?.join("helper.log"),
            owner,
            stop,
            || {
                handle
                    .set_service_status(status(ServiceState::Running, true))
                    .map_err(service_error)
            },
            || {
                let _ = handle.set_service_status(status(ServiceState::StopPending, true));
            },
        ))
    })();
    let _ = handle.set_service_status(status(ServiceState::Stopped, result.is_ok()));
}

pub struct Listener {
    next: Mutex<NamedPipeServer>,
    sddl: String,
}

impl Listener {
    pub fn bind(owner: &Owner) -> io::Result<Self> {
        let sddl = format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{owner})");
        Ok(Self {
            next: Mutex::new(Self::create(&sddl, true)?),
            sddl,
        })
    }

    fn create(sddl: &str, first: bool) -> io::Result<NamedPipeServer> {
        let descriptor = descriptor(sddl)?;
        let mut attributes = attributes(&descriptor);
        unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(
                    PIPE,
                    (&mut attributes as *mut SECURITY_ATTRIBUTES).cast(),
                )
        }
    }

    pub async fn accept(&self) -> io::Result<NamedPipeServer> {
        let mut next = self.next.lock().await;
        next.connect().await?;
        let successor = Self::create(&self.sddl, false)?;
        Ok(std::mem::replace(&mut *next, successor))
    }
}

pub async fn request(value: Value, deadline: Duration) -> io::Result<Value> {
    tokio::time::timeout(deadline, async {
        let mut client = loop {
            match ClientOptions::new()
                .security_qos_flags(SECURITY_IDENTIFICATION)
                .open(PIPE)
            {
                Ok(client) => break client,
                Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
                Err(error) => return Err(error),
            }
        };
        protocol::write_frame(&mut client, &value).await?;
        let frame = protocol::read_frame(&mut client).await?;
        Ok(serde_json::from_slice(&frame)?)
    })
    .await
    .map_err(io::Error::from)?
}

#[derive(Debug)]
struct ScriptExit(i32);

impl std::fmt::Display for ScriptExit {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            out,
            "A Windows network operation failed at step {}.",
            self.0
        )
    }
}

impl std::error::Error for ScriptExit {}

pub(crate) fn script_exit(error: &io::Error) -> Option<i32> {
    error
        .get_ref()?
        .downcast_ref::<ScriptExit>()
        .map(|failure| failure.0)
}

pub(crate) fn powershell(script: &str, input: &Value) -> io::Result<Vec<u8>> {
    let system = directory(&FOLDERID_System)?;
    let executable = system.join(r"WindowsPowerShell\v1.0\powershell.exe");
    let encoded = base64::engine::general_purpose::STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    let mut child = Command::new(executable)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &encoded,
        ])
        .env_remove("PSModulePath")
        .env("TRACVPN_HELPER_INPUT", input.to_string())
        .current_dir(system)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    const OUTPUT_LIMIT: u64 = 64 * 1024;
    let stdout = child.stdout.take().expect("piped PowerShell output");
    let output = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take(OUTPUT_LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > OUTPUT_LIMIT {
            return Err(error(
                "A Windows network operation produced oversized output.",
            ));
        }
        Ok(bytes)
    });
    let deadline = Instant::now() + Duration::from_secs(65);
    loop {
        if let Some(status) = child.try_wait()? {
            if status.success() {
                return output
                    .join()
                    .map_err(|_| error("Could not read the Windows network operation result."))?;
            }
            return Err(io::Error::other(ScriptExit(status.code().unwrap_or(-1))));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "A Windows network operation timed out.",
            ));
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}
