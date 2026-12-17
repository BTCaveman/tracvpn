mod network;
mod platform;
mod protocol;
mod service;

use std::io;
use std::process::ExitCode;
use std::time::Duration;

use serde_json::json;

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("tracvpn-helper: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> io::Result<u8> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["status", "--json"] => {
            let (installed, running) = platform::registration_status()?;
            let reply = if running {
                runtime()?
                    .block_on(platform::request(
                        json!({"op":"status"}),
                        Duration::from_secs(2),
                    ))
                    .ok()
            } else {
                None
            };
            let tunnel_up = if running {
                reply.as_ref().and_then(|value| value["tunnelUp"].as_bool())
            } else {
                Some(false)
            };
            let physical_sources = reply
                .as_ref()
                .and_then(|value| value.get("physicalSources"))
                .cloned()
                .or_else(|| {
                    network::physical_sources()
                        .ok()
                        .map(|sources| json!(sources))
                });
            println!(
                "{}",
                json!({
                    "installed": installed,
                    "running": running,
                    "version": reply.as_ref().and_then(|v| v["version"].as_str()).unwrap_or(protocol::VERSION),
                    "tunnelUp": tunnel_up,
                    "physicalSources": physical_sources,
                    "tunnelAddress": reply.as_ref().and_then(|v| v["tunnelAddress"].as_str()),
                    "cleanupPending": reply.as_ref().and_then(|value| value["cleanupPending"].as_bool())
                })
            );
        }
        ["elevate-install", "--owner", owner] => {
            let owner = platform::parse_owner(owner)?;
            return platform::elevate(Some(&owner));
        }
        ["elevate-uninstall"] => return platform::elevate(None),
        ["install", "--owner", owner] => platform::install(&platform::parse_owner(owner)?)?,
        ["uninstall"] => platform::uninstall()?,
        ["service"] => platform::run_service()?,
        ["down"] => {
            let reply = runtime()?.block_on(platform::request(
                json!({"op":"down"}),
                Duration::from_secs(75),
            ))?;
            println!("{reply}");
            return Ok(if reply["ok"] == true { 0 } else { 1 });
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Use status --json, install --owner ID, elevate-install --owner ID, uninstall, elevate-uninstall, service, or down.",
            ));
        }
    }
    Ok(0)
}

fn runtime() -> io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
}

fn error(message: impl Into<String>) -> io::Error {
    io::Error::other(message.into())
}
