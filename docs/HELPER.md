# Everything mode and the system helper

## Install and remove

AgentHub 0.2.49 or later verifies and stages the helper in `.agenthub-bin/` when it installs TracVPN from a release. Windows stages `wintun.dll` beside `tracvpn-helper.exe`. The six packages cover x64 and ARM64 on Windows, macOS and Linux.

With TracVPN running, choose **Install helper** in the dashboard or run `tracvpn helper install`. Approve the Windows UAC or macOS administrator prompt. On Linux, the helper uses `pkexec` when available and otherwise prints the exact command to run with `sudo`. Use `tracvpn helper status` to check the service and `tracvpn everything on` before connecting to an exit that supports UDP. Run `tracvpn helper uninstall` to bring down the tunnel and remove the helper.

The installer copies the helper outside the app directory and registers a privileged service that starts at boot. It records the installing account and restricts local control to that account and the platform's privileged identities. Uninstall stops the service, cleans up the tunnel and removes the installation, including the Wintun driver when the helper added it. On Windows, removal of an in-use executable can be deferred until reboot.

| Platform | Service | Installed helper |
| --- | --- | --- |
| Windows | Service Control Manager `TracVpnHelper` | `%ProgramFiles%\TracVPN\helper\tracvpn-helper.exe` |
| macOS | launchd `network.tracvpn.helper` | `/Library/PrivilegedHelperTools/tracvpn-helper` |
| Linux | systemd `tracvpn-helper.service` | `/usr/local/libexec/tracvpn-helper` |

## Build locally

From `helper/`, with Rustup and the platform's native C toolchain installed, select the target that matches both the operating system and TracVPN's Node architecture. GitHub Actions uses the pinned [Rust toolchain](../helper/rust-toolchain.toml) and tests the six targets on native runners.

| Platform | Rust target |
| --- | --- |
| Windows x64 | `x86_64-pc-windows-msvc` |
| Windows ARM64 | `aarch64-pc-windows-msvc` |
| macOS x64 | `x86_64-apple-darwin` |
| macOS ARM64 | `aarch64-apple-darwin` |
| Linux x64 | `x86_64-unknown-linux-gnu` |
| Linux ARM64 | `aarch64-unknown-linux-gnu` |

On macOS or Linux, set `target` to the corresponding target before running these commands.

```sh
rustup toolchain install
rustup target add "$target"
cargo test --locked --target "$target"
cargo build --release --locked --target "$target"
mkdir -p "dist/$target"
cp "target/$target/release/tracvpn-helper" "dist/$target/"
```

On Windows, install Visual Studio C++ Build Tools, the Windows SDK for the target, and LLVM for ARM64. Set `$target` to the matching Windows target in PowerShell.

```powershell
rustup toolchain install
rustup target add $target
$env:RUSTFLAGS = '-C target-feature=+crt-static'
cargo test --locked --target $target
cargo build --release --locked --target $target
New-Item -ItemType Directory -Force "dist/$target"
Copy-Item "target/$target/release/tracvpn-helper.exe" "dist/$target/"
```

Verify the [official Wintun 0.14.1 ZIP](https://www.wintun.net/) against the checksum in the [helper README](../helper/README.md#windows-builds). Extract the matching DLL from `wintun/bin/amd64/` or `wintun/bin/arm64/` and copy it and the Wintun license to `dist/$target/`. The helper checks the DLL digest during installation. TracVPN finds these development builds under `helper/dist/<target>/`.

## Network changes and recovery

The helper creates a virtual network adapter and forwards TCP to TracVPN over local SOCKS5. It sends IPv4 UDP to the daemon over a separate loopback connection, keeping one exit association per app endpoint. DNS uses public resolvers via the exit. In the default setup, LAN traffic stays direct and external IPv6 is blocked. Platform-specific routing keeps TracVPN's own connection to the exit on the physical interface.

- **Windows** uses Wintun, split routes, a temporary Name Resolution Policy Table rule and Windows Defender Firewall rules scoped to the adapters that are up when the tunnel starts. It checks strong-host routing for the physical source.
- **macOS** uses `utun`, split and interface-scoped routes, a supplemental SystemConfiguration resolver and a pf anchor (`com.apple/250.TracVPN`, evaluated by the system's `/etc/pf.conf`). While the tunnel is up the anchor lets name lookups (ports 53 and 853) leave only through the tunnel and refuses, on every interface but the tunnel, everything to well-known public DNS services and the resolvers macOS knew before, and global IPv6, because macOS also sends interface-scoped queries to the physical interface's resolvers and upgrades known public resolvers to encrypted DNS; with `vpn.lan tunnel` it blocks the local subnet (DHCP excepted). It also refuses new TCP connections that an app pins to a non-tunnel interface, except to local networks (existing connections keep running). With IPv6 blocked, the helper answers IPv6 connection attempts with a TCP reset on every platform, so apps fall back to IPv4 at once. `pfctl -E` returns a token that is kept in the journal and released on stop or recovery.
- **Linux** uses TUN, a dedicated routing table, an underlay source rule, a `systemd-resolved` routing domain on the TUN link and a temporary nftables table. The helper requires the systemd-resolved stub and `nft`.

On Linux and Windows, Everything mode refuses outbound DNS on ports 53 and 853, known and previously configured public IPv4 DNS resolvers, global IPv6, and new Internet TCP connections on the covered interfaces outside the tunnel (local network addresses, IPv4 and IPv6, stay reachable). A local DNS server's unicast port 53 is subject to that policy even in LAN-direct mode.

On the tested Windows 11 build, applications waiting for a blocked UDP reply timed out, and enabling the TCP rule reset an existing public connection pinned to Ethernet.

Before altering the network, the helper writes a recovery journal. Turning Everything mode off, disconnecting, or going 20 seconds without a keepalive initiates teardown. A configured revert timer can also trigger it. Teardown releases the adapter and removes the helper's routes, DNS and firewall policy. The service retries journaled cleanup when it restarts after a crash. Once cleanup completes, traffic resumes over the normal connection. `status --json` on the helper exposes `tunnelUp` and `cleanupPending`.

## Platform verification

These checks were recorded in the helper branch through commit `484bccb` on December 17, 2026.

| Platform | Coverage |
| --- | --- |
| Windows 11 ARM64 (UTM) | With the real TracVPN 0.6 daemon, system DNS and direct HTTPS worked through the exit, a HyperDHT node used three UDP associations, and disconnect restored the routing table. Guarded fixture runs verified source bypass, external IPv6 blocking, explicit down, keepalive expiry, crash recovery, the independent 300-second deadline and uninstall. Routes, DNS, NRPT and firewall snapshots matched after cleanup. |
| Windows 11 x64 (Hyper-V) | The real daemon passed DNS, HTTPS, HyperDHT and routing restoration with the statically linked C runtime. The guest lacked an IPv6 baseline. |
| Ubuntu 24.04 ARM64 (Lima) | The systemd service installed and ran. The fixture verified DNS over UDP, HTTPS over SOCKS, physical-source bypass, and IPv6 block policy with link-local routing. Explicit down, keepalive expiry, a service restart after `SIGKILL`, and uninstall restored the route, rule, and resolver snapshots byte-for-byte. The real daemon also passed DNS and HTTPS with the proxy disabled in curl, recorded UDP replies, kept SSH reachable and restored all five snapshots on disconnect. |
| macOS ARM64 and x64 | Locked compile checks passed for both targets. ARM64 also passed eight network-free unit tests and host Clippy. Live macOS installation, routing and DNS remain unverified. |
| Linux x64 | Locked compile check passed. Live tunnel behavior remains unverified. |

Windows testing used an elevated VM session. Interactive elevation, LAN tunnel mode and IPv6 tunnel mode remain unverified in the recorded runs. The [helper README](../helper/README.md) covers the IPC, packet handling and platform-specific policies.
