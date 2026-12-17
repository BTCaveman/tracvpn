# TracVPN system helper

`tracvpn-helper` runs the system TUN adapter. It forwards TCP to the TracVPN daemon's local SOCKS5 listener and carries IPv4 UDP over a separate loopback relay. Each UDP frame carries the application endpoint so the daemon can use one exit association for all of that application's destinations. The TCP engine is the unmodified MIT-licensed crates.io release pinned in `Cargo.lock`. [tun2proxy 0.8.9](https://docs.rs/crate/tun2proxy/0.8.9).

The helper has been tested at runtime on Windows 11 ARM64 and x86-64, and on Ubuntu 24.04 ARM64. Both macOS targets and Linux x86-64 have passed cross-target compile checks.

See [Everything mode and the helper](../docs/HELPER.md) for native builds, installation and the verification history.

## Windows builds

The following commands run from `helper/` with Rust 1.99.1 and LLVM available on the build Mac. They use cargo-xwin 0.25.0 and keep downloads, SDK files, and the supplemental Rust target in `.work/`.

```sh
mkdir -p .work/bin .work/rust-sysroot/lib/rustlib
curl -fsSL https://github.com/rust-cross/cargo-xwin/releases/download/v0.25.0/cargo-xwin-v0.25.0.universal2-apple-darwin.tar.gz -o .work/cargo-xwin.tgz
printf '%s\n' '55daad8f5c26263a94a08202784bc959d6001f361fc6a9a915ffaf2be44572cb  .work/cargo-xwin.tgz' | shasum -a 256 -c -
tar -xzf .work/cargo-xwin.tgz -C .work

toolchain=$(rustc --print sysroot)
for entry in "$toolchain"/lib/rustlib/*; do
  [ -e ".work/rust-sysroot/lib/rustlib/${entry##*/}" ] ||
    ln -s "$entry" ".work/rust-sysroot/lib/rustlib/${entry##*/}"
done
for target in aarch64-pc-windows-msvc x86_64-pc-windows-msvc; do
  [ ! -e ".work/rust-sysroot/lib/rustlib/$target" ] || continue
  component="rust-std-1.99.1-$target"
  base="https://static.rust-lang.org/dist/$component.tar.xz"
  curl -fsSL "$base" -o ".work/$component.tar.xz"
  curl -fsSL "$base.sha256" -o ".work/$component.sha256"
  printf '%s  %s\n' "$(awk '{print $1; exit}' ".work/$component.sha256")"     ".work/$component.tar.xz" | shasum -a 256 -c -
  tar -xf ".work/$component.tar.xz" -C .work
  mv ".work/$component/rust-std-$target/lib/rustlib/$target" .work/rust-sysroot/lib/rustlib/
done

cat > .work/bin/lld-link <<'LINKER'
#!/bin/sh
if [ "$1" = "-flavor" ] && [ "$2" = "link" ]; then shift 2; fi
host=$(rustc -vV | sed -n 's/^host: //p')
exec "$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-lld" -flavor link "$@"
LINKER
chmod +x .work/bin/lld-link

export PATH="$PWD/.work/bin:/opt/homebrew/opt/llvm/bin:$PATH"
export CARGO_HOME="$PWD/.work/cargo"
export XWIN_CACHE_DIR="$PWD/.work/xwin"
export XWIN_CROSS_COMPILER=clang
# crt-static: link the C runtime into the exe, so it runs on Windows without the Visual C++ redistributable
# (a clean Windows x64 failed with 0xC0000135, DLL not found, before this).
export RUSTFLAGS="--sysroot=$PWD/.work/rust-sysroot -C target-feature=+crt-static"
.work/cargo-xwin cache windows-msvc-sysroot
.work/cargo-xwin build --release --locked \
  --target aarch64-pc-windows-msvc --target x86_64-pc-windows-msvc

curl -fsSL https://www.wintun.net/builds/wintun-0.14.1.zip -o .work/wintun.zip
printf '%s\n' '07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51  .work/wintun.zip' | shasum -a 256 -c -
for arch in arm64 amd64; do
  case "$arch" in
    arm64) target=aarch64-pc-windows-msvc ;;
    amd64) target=x86_64-pc-windows-msvc ;;
  esac
  out="dist/$target"
  mkdir -p "$out"
  cp "target/$target/release/tracvpn-helper.exe" "$out/"
  unzip -p .work/wintun.zip "wintun/bin/$arch/wintun.dll" > "$out/wintun.dll"
  unzip -p .work/wintun.zip wintun/LICENSE.txt > "$out/Wintun-LICENSE.txt"
done
unset RUSTFLAGS
```

From the repository root, the packages are in `helper/dist/aarch64-pc-windows-msvc/` and `helper/dist/x86_64-pc-windows-msvc/`. Each contains `tracvpn-helper.exe`, the corresponding signed `wintun.dll`, and `Wintun-LICENSE.txt`. The installer checks the DLL digest before copying it. [Official Wintun download and archive checksum](https://www.wintun.net/).

| Wintun 0.14.1 file | SHA-256 |
| --- | --- |
| Official ZIP | `07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51` |
| ARM64 DLL | `f7ba89005544be9d85231a9e0d5f23b2d15b3311667e2dad0debd344918a3f80` |
| AMD64 DLL | `e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce` |

## Linux ARM64 build

Run from `helper/` with Rust 1.99.1, the `aarch64-unknown-linux-gnu` Rust target, cargo-zigbuild, and Zig 0.17.1.

```sh
CARGO_HOME="$PWD/.work/cargo" cargo zigbuild --release --locked --target aarch64-unknown-linux-gnu
mkdir -p dist/aarch64-unknown-linux-gnu
cp target/aarch64-unknown-linux-gnu/release/tracvpn-helper dist/aarch64-unknown-linux-gnu/
```

The package contains the `tracvpn-helper` executable at `helper/dist/aarch64-unknown-linux-gnu/tracvpn-helper`.

### Unix compile checks

With the four Rust targets installed, run the following from `helper/`.

```sh
CARGO_HOME="$PWD/.work/cargo" cargo check --locked   --target aarch64-apple-darwin --target x86_64-apple-darwin   --target aarch64-unknown-linux-gnu --target x86_64-unknown-linux-gnu
CARGO_HOME="$PWD/.work/cargo" cargo test --locked
```

## Install and remove

On Windows, run from the staged package containing both `tracvpn-helper.exe` and `wintun.dll`.

```powershell
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
.\tracvpn-helper.exe elevate-install --owner $owner
.\tracvpn-helper.exe status --json
.\tracvpn-helper.exe elevate-uninstall
```

On macOS or Linux, install from a build for that platform. The Linux service was installed with the direct `sudo` command in the Lima guest.

```sh
./tracvpn-helper elevate-install --owner "$(id -u)"
./tracvpn-helper status --json
./tracvpn-helper elevate-uninstall
```

The direct `install --owner ID` and `uninstall` commands require an administrator token. Windows elevation uses the system UAC prompt. macOS uses the administrator prompt through AppleScript. Linux uses `pkexec` when installed and otherwise prints the exact command to run with `sudo` and exits with status 3. Windows normally removes installed files immediately when uninstalled using the staged executable. If invoked from the installed executable itself, Windows may defer deleting the in-use executable until reboot.

| Platform | Service registration | Installed executable |
| --- | --- | --- |
| Windows | `TracVpnHelper` in the Service Control Manager | `%ProgramFiles%\TracVPN\helper\tracvpn-helper.exe` |
| macOS | `/Library/LaunchDaemons/network.tracvpn.helper.plist` | `/Library/PrivilegedHelperTools/tracvpn-helper` |
| Linux | `/etc/systemd/system/tracvpn-helper.service` | `/usr/local/libexec/tracvpn-helper` |

The service manager runs the system copy with the `service` argument. `status --json` returns `installed`, `running`, `version`, `tunnelUp`, `physicalSources`, `tunnelAddress`, and `cleanupPending`. A `null` tunnel state or cleanup flag means the service state could not be read. The CLI queries physical sources directly when the service is unavailable and returns `null` if that query fails. The local `down` CLI command uses the same IPC as the daemon and can be used by a scheduled rollback task.

## IPC

Windows uses `\\.\pipe\tracvpn-helper`. It accepts local connections from the configured owner SID, SYSTEM, or Administrators. macOS and Linux use `/var/run/tracvpn-helper.sock` and check that the peer UID is the configured owner or 0.

Write one UTF-8 JSON object and a newline per connection. Read one JSON response and a newline. Frames are limited to 4096 bytes including the newline. Unknown fields and duplicate fields are rejected.

```json
{"op":"version"}
{"op":"status"}
{"op":"up","socks":"127.0.0.1:1080","udpRelay":"127.0.0.1:1081","bypassSource":"192.168.1.20","lan":"direct","ipv6":"block","dns":["1.1.1.1","1.0.0.1"],"revertAfterSec":0}
{"op":"keepalive"}
{"op":"down"}
```

- `version` returns `{"ok":true,"version":"0.1.0"}`. `status` returns `ok`, `version`, `tunnelUp`, `physicalSources`, `tunnelAddress`, and `cleanupPending`. `physicalSources` is the current IPv4 address list for eligible non-TUN adapters with a default gateway. `tunnelAddress` is `"198.18.0.2"` while active and `null` while down. `cleanupPending` indicates whether a down tunnel still has a recovery journal.
- Bind both daemon listeners before `up`. `socks` accepts `127.0.0.1` or `[::1]`, with a port from 1024 through 65535. `udpRelay` accepts `127.0.0.1` with a nonzero port. `bypassSource` must be a local IPv4 address on a suitable non-TUN adapter.
- `lan` accepts `direct` or `tunnel`. Direct preserves normal routes to `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, and `224.0.0.0/4`. Loopback remains local.
- `ipv6` accepts `block` or `tunnel`. `dns` accepts one to four public IPv4 resolver addresses and defaults to `1.1.1.1` and `1.0.0.1`. `revertAfterSec` accepts 0 or an integer from 30 through 3600.
- `up` returns `{"ok":true,"udpPort":49152}` with the helper's actual ephemeral port. Send UDP replies from the daemon's bound `udpRelay` socket to `127.0.0.1:udpPort`.
- Send `keepalive` every five seconds after `up`. It returns `{"ok":true,"tunnelUp":true}` while active. Twenty seconds without a keepalive causes cleanup. A nonzero revert timer runs independently. `down` can retry pending cleanup and returns `{"ok":true,"tunnelUp":false}`. Keep both daemon listeners running until `down` completes.
- An error has the form `{"ok":false,"code":"invalid_request","error":"The JSON request has an invalid operation or fields."}`.

### UDP relay frames

Each loopback datagram holds `version (u8 = 1) | app address | remote address | UDP payload`. Each address holds a type byte (`1` for IPv4 or `4` for IPv6), followed by 4 or 16 address bytes and a big-endian `u16` port. An IPv4 frame has a 15-byte header. The payload is the original UDP data, including an empty payload when applicable.

The app address is always the application endpoint. On requests it is the source, and on replies it is the destination. The remote address is the opposite endpoint. Key the exit association by the full app address and port and keep the same association when the remote changes. The helper accepts frames only from the configured loopback peer and injects IPv4 replies with IPv4 and UDP checksums. The current relay carries IPv4 addresses in both fields. The 1400-byte MTU allows up to 1372 bytes of UDP payload in an injected reply. IPv4 fragments and ICMP are dropped, as are IPv6 UDP and IPv6 fragments. IPv6 tunnel mode carries TCP.

## Network behavior

**Windows.** Wintun has address `198.18.0.2/30` and interface metric 1. IPv4 route prefixes exclude loopback and, in LAN-direct mode, the five LAN ranges. The helper requires strong-host IPv4 routing and checks that a route lookup with the supplied source stays on its original interface for TracVPN's UDP link. [Microsoft strong-host routing](https://learn.microsoft.com/en-us/windows/win32/api/netioapi/ns-netioapi-mib_ipinterface_row).

Windows sets adapter DNS and a temporary catch-all Name Resolution Policy Table rule to the configured public resolvers. Windows Defender Firewall also applies the outbound interface policy below to adapters that are up at setup. The helper checks that its policies are active and declines setup when an existing namespace policy conflicts. Windows can emit discovery on Wintun even when its destination is excluded from capture, so the helper filters those packets in LAN-direct mode. [Microsoft Name Resolution Policy Table](https://learn.microsoft.com/en-us/powershell/module/dnsclient/add-dnsclientnrptrule).

DNS answers contain real resolver results. UDP DNS follows the UDP relay, and TCP DNS follows SOCKS CONNECT like other TCP traffic. In IPv6 block mode, a temporary outbound firewall rule blocks non-link-local IPv6. In IPv6 tunnel mode, split IPv6 routes and overrides for existing more-specific underlay routes capture external IPv6 traffic, and the engine accepts IPv6 TCP destinations.

**Linux.** The helper creates `TracVPN`, uses a dedicated routing table, and installs a higher-priority source policy that sends the daemon-bound source to the main table. An unreachable rule prevents that source from falling back to TUN when its ordinary path is unavailable. The IPv6 block policy preserves scoped link-local routes. DNS needs the systemd-resolved stub and uses the TUN link's `~.` routing domain. The outbound interface policy uses `nft` and a temporary `inet tracvpn_egress` table. Existing DNS routing domains, competing early policy rules, and a table using the same name cause setup to fail. [systemd-resolved routing domains](https://www.freedesktop.org/software/systemd/man/255/systemd-resolved.html).

On Linux and Windows, the outbound interface policy covers TCP and UDP ports 53 and 853, known and previously configured public IPv4 DNS resolvers, global IPv6, and new TCP connections outside the LAN IPv4 ranges and local IPv6 (`fc00::/7`, `fe80::/10`). It exempts the tunnel and loopback. Local unicast DNS on port 53 is blocked off the tunnel even in LAN-direct mode.

Linux rejects blocked packets and matches initial SYNs for the general TCP restriction. Windows Defender Firewall silently blocks UDP datagrams on the tested Windows 11 build. It can also reset existing public TCP connections when the Ethernet rule becomes active.

**macOS.** The adapter has an automatically allocated `utunN` name. The code checks the physical interface's scoped route and installs split routes and a supplemental SystemConfiguration resolver. The intended daemon integration binds the bypass socket to the owning interface with `IP_BOUND_IF` as well as binding its IPv4 address. Source binding alone, IPv6 behavior with more-specific routes, and resolver precedence remain unverified.

The recovery marker is written before network changes. Shutdown releases the adapter and removes the helper-owned policies. The service retries journaled cleanup at startup after a crash. Logs rotate at 128 KiB and record lifecycle events without traffic contents or destinations. They live at `%SystemRoot%\Logs\TracVPN\helper.log` on Windows, `/var/log/tracvpn-helper/helper.log` on macOS, and `/var/lib/tracvpn-helper/helper.log` on Linux. Linux keeps the log in the root-owned state directory so it also works on systems with a group-writable `/var/log`.

## Verification

See [platform verification](../docs/HELPER.md#platform-verification) for the recorded VM and compile checks.
