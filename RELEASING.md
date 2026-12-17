# Releasing TracVPN 0.7.0

The maintainer releases from `BTCaveman/tracvpn`. GitHub Actions uses the repository's built-in `GITHUB_TOKEN` and GitHub's attestation service.

1. Merge the release changes. Confirm that `package.json` and `agenthub.json` declare `0.7.0`, that the manifest names `v0.7.0`, and that its six helper filenames use `0.7.0`. Review the **Native helper** checks on the merge commit.
2. Push the release tag from `BTCaveman/tracvpn`.

   ```sh
   git tag -a v0.7.0 -m 'TracVPN 0.7.0'
   git push origin refs/tags/v0.7.0
   ```

3. Wait for **Native helper** on the tag. Each native runner tests the locked helper, builds the release executable and uploads its archive and digest. The final job verifies all six digests, writes the combined `SHA256SUMS`, generates the detached `agenthub.json`, attests the files and attaches them to the tagged release. It creates a draft if the release does not exist. Keep any existing release in draft until the assets are ready.
4. Review the release notes and confirm that the draft contains six helper archives, `SHA256SUMS` and `agenthub.json`. Publish the draft when the tag workflow succeeds. To check a downloaded asset locally, run the following from the directory containing the release files.

   ```sh
   shasum -a 256 -c SHA256SUMS
   gh attestation verify tracvpn-helper-0.7.0-win32-x64.zip --repo BTCaveman/tracvpn
   ```

5. Install from `BTCaveman/tracvpn` in AgentHub 0.2.49 or later to verify that it offers `v0.7.0` and stages the helper. The Windows ZIP contains `tracvpn-helper.exe`, `wintun.dll` and the license files at its root. The Unix archive contains `tracvpn-helper` at its root.

## AgentHub checksums

The `agenthub.json` committed in the tag declares the filenames, archive types, executables and attestation repository. It omits `runtime.assets.<platform>.sha256` and retains the standard source checksum placeholder `TO_BE_FILLED_BY_REGISTRY_BUILD`. The workflow copies that manifest, computes `source.sha256` from GitHub's `legacy.tar.gz/refs/tags/v0.7.0` source archive and fills each helper digest from the built archives. The resulting `agenthub.json` is a separate release attachment.

AgentHub validates the detached manifest and uses its digests to check the source archive and selected helper. When comparing the manifests, it fills omitted helper digests in the tagged file from the detached copy. Keep the tag fixed. The workflow supplies all release digests automatically. If this release is added to an AgentHub registry, use the completed manifest, since the registry builder only fills the source digest.

If the release job needs a retry, rerun the failed job so it uses the original matrix artifacts. The upload step keeps identical assets and stops on a conflicting asset. A fresh build can produce different bytes even for the same tag.
