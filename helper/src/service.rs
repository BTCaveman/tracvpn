use std::collections::HashSet;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep_until, timeout};
use tun2proxy::CancellationToken;

use crate::network::{self, Tunnel};
use crate::platform;
use crate::protocol::{self, Request, VERSION};

const KEEPALIVE_TIMEOUT: Duration = Duration::from_secs(20);
const FRAME_TIMEOUT: Duration = Duration::from_secs(2);

struct Call {
    request: Request,
    reply: oneshot::Sender<Value>,
}

pub async fn run(
    directory: PathBuf,
    log_path: PathBuf,
    owner: platform::Owner,
    stop: CancellationToken,
    ready: impl FnOnce() -> io::Result<()>,
    stopping: impl FnOnce(),
) -> io::Result<()> {
    let log = Log(log_path);
    log.record("service starting");
    if let Err(error) = network::recover(&directory) {
        log.record("startup recovery failed");
        return Err(error);
    }
    let listener = platform::Listener::bind(&owner)?;
    ready()?;
    let (sender, mut calls) = mpsc::channel::<Call>(16);
    let mut clients = JoinSet::new();
    let mut active: Option<Tunnel> = None;
    let mut last_keepalive = Instant::now();
    let mut revert_at: Option<Instant> = None;
    let slots = Arc::new(Semaphore::new(16));
    let accept_error = loop {
        let now = Instant::now();
        let wake = if active.is_some() {
            (now + Duration::from_millis(200))
                .min(last_keepalive + KEEPALIVE_TIMEOUT)
                .min(revert_at.unwrap_or(now + KEEPALIVE_TIMEOUT))
        } else {
            now + KEEPALIVE_TIMEOUT
        };
        tokio::select! {
            biased;
            _ = stop.cancelled() => break None,
            _ = sleep_until(wake) => {},
            Some(call) = calls.recv() => {
                let response = match call.request {
                    Request::Version {} => json!({"ok":true,"version":VERSION}),
                    Request::Status {} => match network::physical_sources() {
                        Ok(sources) => json!({
                            "ok":true, "version":VERSION, "tunnelUp":active.is_some(),
                            "physicalSources":sources, "tunnelAddress":active.as_ref().map(|_| network::ADDRESS),
                            "cleanupPending":active.is_none() && network::needs_cleanup(&directory)
                        }),
                        Err(_) => failure("adapter_lookup_failed", "The helper could not list physical IPv4 sources."),
                    },
                    Request::Up(mut up) => {
                        if active.is_some() {
                            failure("already_up", "The tunnel is already up.")
                        } else {
                            match up.validate() {
                                Err(message) => failure("invalid_request", message),
                                Ok(()) => {
                                    // Retain resolver preference while normalizing duplicates.
                                    let mut seen = HashSet::new();
                                    up.dns.retain(|address| seen.insert(*address));
                                    match Tunnel::start(&directory, &up).await {
                                        Ok(tunnel) => {
                                            last_keepalive = Instant::now();
                                            revert_at = (up.revert_after_sec != 0).then(|| {
                                                last_keepalive + Duration::from_secs(up.revert_after_sec.into())
                                            });
                                            let port = tunnel.udp_port;
                                            active = Some(tunnel);
                                            log.record("tunnel up");
                                            json!({"ok":true,"udpPort":port})
                                        }
                                        Err(error) => {
                                            log.record(error.event);
                                            failure(error.code, error.message)
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Request::Keepalive {} => {
                        if active.is_some() {
                            last_keepalive = Instant::now();
                            json!({"ok":true,"tunnelUp":true})
                        } else {
                            failure("tunnel_down", "The tunnel is down.")
                        }
                    }
                    Request::Down {} => {
                        match down(&directory, active.take()).await {
                            Ok(()) => {
                                log.record("tunnel down");
                                json!({"ok":true,"tunnelUp":false})
                            }
                            Err(_) => {
                                log.record("tunnel cleanup failed");
                                failure("cleanup_failed", "Tunnel cleanup failed. Retry down or restart the helper service.")
                            }
                        }
                    }
                };
                let _ = call.reply.send(response);
            },
            connection = listener.accept() => match connection {
                Ok(connection) => {
                    if let Ok(permit) = slots.clone().try_acquire_owned() {
                        let sender = sender.clone();
                        clients.spawn(async move {
                            let _permit = permit;
                            serve(connection, sender).await;
                        });
                    }
                }
                Err(error) => break Some(error)
            },
            _ = clients.join_next(), if !clients.is_empty() => {},
        }

        let now = Instant::now();
        if let Some(tunnel) = &active {
            let reason = if tunnel.finished() {
                Some("engine stopped")
            } else if revert_at.is_some_and(|deadline| now >= deadline) {
                Some("revert timer expired")
            } else if now.duration_since(last_keepalive) >= KEEPALIVE_TIMEOUT {
                Some("keepalive expired")
            } else {
                None
            };
            if let Some(reason) = reason {
                log.record(reason);
                if down(&directory, active.take()).await.is_err() {
                    log.record("tunnel cleanup failed");
                }
            }
        }
    };
    stopping();
    clients.abort_all();
    let result = down(&directory, active.take()).await;
    log.record(if result.is_ok() {
        "service stopped"
    } else {
        "shutdown cleanup failed"
    });
    result?;
    accept_error.map_or(Ok(()), Err)
}

async fn down(directory: &Path, active: Option<Tunnel>) -> io::Result<()> {
    let closed = if let Some(tunnel) = active {
        tunnel.stop().await
    } else {
        Ok(())
    };
    network::recover(directory).and(closed)
}

async fn serve(mut stream: impl AsyncRead + AsyncWrite + Unpin, sender: mpsc::Sender<Call>) {
    let reply = match timeout(FRAME_TIMEOUT, protocol::read_frame(&mut stream)).await {
        Ok(Ok(frame)) => match serde_json::from_slice::<Request>(&frame) {
            Ok(request) => {
                let (reply, answer) = oneshot::channel();
                if sender.send(Call { request, reply }).await.is_err() {
                    return;
                }
                match answer.await {
                    Ok(reply) => reply,
                    Err(_) => return,
                }
            }
            Err(_) => failure(
                "invalid_request",
                "The JSON request has an invalid operation or fields.",
            ),
        },
        _ => failure(
            "invalid_frame",
            "Send one newline-terminated JSON request of at most 4096 bytes.",
        ),
    };
    let _ = timeout(FRAME_TIMEOUT, protocol::write_frame(&mut stream, &reply)).await;
}

fn failure(code: &str, message: &str) -> Value {
    json!({"ok":false,"code":code,"error":message})
}

struct Log(PathBuf);

impl Log {
    fn record(&self, event: &'static str) {
        if fs::metadata(&self.0).is_ok_and(|metadata| metadata.len() >= 128 * 1024)
            && fs::rename(&self.0, self.0.with_extension("log.1")).is_err()
        {
            return;
        }
        if let Ok(mut file) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.0)
        {
            let seconds = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let _ = writeln!(file, "{seconds} {event}");
        }
    }
}
