$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$tag = 'TracVPN helper 55a0ed83'
$rules = @('TracVPN.Resolver.TCP', 'TracVPN.Resolver.UDP', 'TracVPN.IPv6.Block')
$egressNames = 'TracVPN.Egress.*'
$step = 1

try {
    $cfg = ConvertFrom-Json $env:TRACVPN_HELPER_INPUT
    switch ($cfg.op) {
        'prepare' {
            $step = 10
            if (Get-NetAdapter -IncludeHidden | Where-Object { $_.Name -eq 'TracVPN' -or [string]$_.InterfaceGuid -eq $cfg.guid }) {
                exit 11
            }
            $source = @(Get-NetIPAddress -AddressFamily IPv4 -IPAddress $cfg.source -ErrorAction SilentlyContinue |
                Where-Object { $_.AddressState -eq 'Preferred' })
            if ($source.Count -ne 1) { exit 12 }
            $adapter = Get-NetAdapter -InterfaceIndex $source[0].InterfaceIndex -IncludeHidden
            if ($adapter.Status -ne 'Up' -or $adapter.InterfaceType -in @(24, 53, 131) -or
                $adapter.InterfaceDescription -match '(?i)wintun|wireguard|tap-windows|vpn|tunnel') { exit 12 }
            $interfaces = @(Get-NetIPInterface -AddressFamily IPv4 |
                Where-Object { $_.ConnectionState -eq 'Connected' })
            if ($interfaces | Where-Object { $_.WeakHostSend -eq 'Enabled' -or $_.WeakHostReceive -eq 'Enabled' }) {
                exit 13
            }

            $step = 14
            if (Get-DnsClientNrptPolicy -Effective) { exit 15 }
            if (Get-NetFirewallRule -PolicyStore PersistentStore |
                Where-Object { $_.Name -in $rules -or $_.Name -like $egressNames }) { exit 16 }
            if (Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { $_.Enabled -ne 'True' }) {
                exit 17
            }
            $configured = @(Get-DnsClientServerAddress -AddressFamily IPv4 |
                ForEach-Object { $_.ServerAddresses } | Sort-Object -Unique)

            $step = 18
            $driverText = & "$env:SystemRoot\System32\pnputil.exe" /enum-drivers /class Net
            if ($LASTEXITCODE -ne 0) { exit 18 }
            @{ index = $source[0].InterfaceIndex; hasDriver = [bool]($driverText -match '(?i)wintun\.inf\s*$')
               configuredResolvers = $configured } |
                ConvertTo-Json -Compress
        }

        'dns' {
            $step = 20
            $resolvers = [string[]]$cfg.resolvers
            Set-DnsClientServerAddress -InterfaceIndex $cfg.index -ServerAddresses $resolvers
            Add-DnsClientNrptRule -Namespace '.' -NameServers $resolvers -Comment $tag -DisplayName 'TracVPN DNS'
            $step = 21
            $expectedServers = ($resolvers | Sort-Object -Unique) -join ','
            $effective = @(Get-DnsClientNrptPolicy -Effective | Where-Object {
                $actualServers = ($_.NameServers -split '[,;\s]+' | Sort-Object -Unique) -join ','
                '.' -in $_.Namespace -and $expectedServers -eq $actualServers
            })
            if ($effective.Count -ne 1) { exit 21 }

            $step = 22
            foreach ($transport in @('TCP', 'UDP')) {
                New-NetFirewallRule -PolicyStore PersistentStore -Name "TracVPN.Resolver.$transport" `
                    -DisplayName "TracVPN DNS Client $transport" -Group $tag -Direction Outbound -Action Block `
                    -Service Dnscache -Protocol $transport -RemotePort 53 -RemoteAddress ([string[]]$cfg.otherDns) |
                    Out-Null
            }
            if ($cfg.block) {
                $step = 23
                New-NetFirewallRule -PolicyStore PersistentStore -Name 'TracVPN.IPv6.Block' `
                    -DisplayName 'TracVPN non-link-local IPv6' -Group $tag -Direction Outbound -Action Block `
                    -RemoteAddress @('::2-fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
                        'fec0::-ff00:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
                        'ff03::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff') | Out-Null
            }

            $step = 25
            $outside = @(Get-NetAdapter -IncludeHidden | Where-Object {
                $_.Status -eq 'Up' -and $_.ifIndex -ne $cfg.index -and $_.InterfaceType -ne 24
            })
            if ($cfg.physicalIndex -notin $outside.ifIndex) { exit 25 }
            $aliases = @($outside | ForEach-Object { [System.Management.Automation.WildcardPattern]::Escape($_.Name) })
            foreach ($rule in $cfg.egress) {
                $parameters = @{
                    PolicyStore = 'PersistentStore'; Name = $rule.Name; DisplayName = $rule.Name
                    Group = $tag; Direction = 'Outbound'; Action = 'Block'; InterfaceAlias = $aliases
                }
                if ($rule.Protocol) { $parameters.Protocol = [string]$rule.Protocol }
                if ($rule.RemotePort) { $parameters.RemotePort = [string[]]$rule.RemotePort }
                if ($rule.RemoteAddress) { $parameters.RemoteAddress = [string[]]$rule.RemoteAddress }
                New-NetFirewallRule @parameters | Out-Null
            }

            $step = 24
            $expected = @('TracVPN.Resolver.TCP', 'TracVPN.Resolver.UDP') + @($cfg.egress.Name)
            if ($cfg.block) { $expected += 'TracVPN.IPv6.Block' }
            $active = @(Get-NetFirewallRule -Name $expected -PolicyStore ActiveStore -ErrorAction SilentlyContinue |
                Where-Object { $_.Group -eq $tag -and $_.Enabled -eq 'True' })
            if ($active.Count -ne $expected.Count) { exit 24 }
            Clear-DnsClientCache
        }

        'recover' {
            $failed = 0

            try {
                $nrpt = @(Get-DnsClientNrptRule | Where-Object { $_.Comment -eq $tag })
                foreach ($rule in $nrpt) {
                    try {
                        Remove-DnsClientNrptRule -Name $rule.Name -Force
                    } catch {
                        # Windows 11 can fail inside the local NRPT CIM provider.
                        # Remove only the local rule whose GUID and values we own.
                        $name = ([guid]$rule.Name).ToString('B')
                        $base = 'HKLM:\SYSTEM\CurrentControlSet\Services\Dnscache\Parameters\DnsPolicyConfig'
                        $key = Join-Path $base $name
                        if (Test-Path -LiteralPath $key) {
                            $stored = Get-ItemProperty -LiteralPath $key
                            if ($stored.Comment -ne $tag -or '.' -notin $stored.Name) { throw }
                            Remove-Item -LiteralPath $key
                        }
                    }
                }
                if ($nrpt.Count -ne 0) { Clear-DnsClientCache }
                if (Get-DnsClientNrptRule | Where-Object { $_.Comment -eq $tag }) {
                    throw 'A helper resolver policy remains.'
                }
            } catch {
                $failed = 31
            }

            try {
                Get-NetFirewallRule -PolicyStore PersistentStore |
                    Where-Object { $_.Group -eq $tag -and ($_.Name -in $rules -or $_.Name -like $egressNames) } |
                    Remove-NetFirewallRule
            } catch {
                $failed = 32
            }

            try {
                $nic = @(Get-NetAdapter -IncludeHidden | Where-Object {
                    [string]$_.InterfaceGuid -eq $cfg.guid -and $_.InterfaceDescription -match '(?i)wintun|tracvpn'
                })
                foreach ($device in $nic) {
                    & "$env:SystemRoot\System32\pnputil.exe" /remove-device $device.PnPDeviceID | Out-Null
                }
                if (Get-NetAdapter -IncludeHidden | Where-Object { [string]$_.InterfaceGuid -eq $cfg.guid }) {
                    throw 'The helper adapter remains.'
                }
            } catch {
                $failed = 30
            }
            exit $failed
        }
        default { exit 2 }
    }
    exit 0
} catch {
    exit $step
}
