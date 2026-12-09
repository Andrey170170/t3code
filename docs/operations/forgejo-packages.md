# Fork releases on Forgejo

This fork publishes the server, the Windows desktop app and the Android app to
Forgejo at `git.andrei-homelab.com`, owner `git-god`. The packages are public
to read; publishing needs a personal access token with package write
permission in a file named by `PACKAGE_FOGEJO_TOKEN_FILE`.

The server ships as upstream's executable archive. The generic package `t3`
holds one version per release tag (`v0.1.15-forgejo.3`) with the Linux x64
archive and `SHA256SUMS`, which is GitHub's release download layout, so
upstream's installer and updater use it as a release mirror. Fork builds point
`T3CODE_RELEASE_BASE_URL` at it by default
([cliRelease.ts](../../packages/shared/src/cliRelease.ts)) and read the newest
release from Forgejo's package index instead of GitHub's.

## Release everything

Clients and servers must speak the same orchestration protocol, so a release
normally covers all three apps under one version:

```bash
export PACKAGE_FOGEJO_TOKEN_FILE="$HOME/.config/local_packager/forgejo-token"
npm run release:forgejo
```

It builds and publishes the server archive, then runs the
[Windows desktop](#windows-desktop) and [Android](#android) releases from the
same commit with that version. The release runs in the systemd user unit
`t3code-release-<commit>`, so it outlives the terminal or agent session that
started it, and the command returns once the unit is started. Wait for the
outcome with `scripts/t3code-release --wait`, which can be run again from any
later session. The output goes to `~/.local/state/t3code-release/<commit>/log`,
next to the built server artifact.

The server archive is published first and never withdrawn. Progress is kept
per commit, so when a client build fails (the Windows machine asleep, say) or
the run stops, running the same command again finishes it under the same
version. To publish a commit again under a new number, remove its state
directory first.

## The server archive

`scripts/t3code-server-release build --ref REF --output DIR` builds a commit
the way upstream's release does (server and web bundle, resource monitor,
single executable, archive) and runs upstream's archive smoke test. It needs
`cargo` and `patchelf`, and uses the Node that `engines.node` pins from Volta's
image. Versions are the upstream base version plus a counter,
`0.1.15-forgejo.1`, then `.2`, taken from what Forgejo already holds.
`scripts/t3code-server-release publish DIR` uploads it; files already there
must match, so an interrupted publish can simply run again.

## Install or move a server

On any Linux x64 machine, as the user that will run it. The service keeps its
state in `~/.local/share/t3code`, so make that the T3 home for the `t3`
command too (add the export to your shell profile):

```bash
export T3CODE_HOME=~/.local/share/t3code
mkdir -p "$T3CODE_HOME"
# Bind address and other settings the launcher passes to the server on every start.
printf 'T3CODE_HOST=%s\nT3CODE_PORT=%s\n' 127.0.0.1 3773 >>"$T3CODE_HOME/service.env"
v=$(curl -fsS 'https://git.andrei-homelab.com/api/v1/packages/git-god?type=generic&q=t3&limit=50' |
  python3 -c 'import json,sys; print(next(p["version"] for p in json.load(sys.stdin) if p["name"]=="t3")[1:])')
curl -fsSL https://raw.githubusercontent.com/Andrey170170/t3code/dev_vm/scripts/install.sh |
  T3CODE_VERSION=$v T3CODE_RELEASE_BASE_URL=https://git.andrei-homelab.com/api/packages/git-god/generic/t3 sh
t3 service install
```

The installer checks the archive against `SHA256SUMS` and puts `t3` in
`~/.local/bin`. Drop-ins under `~/.config/systemd/user/t3code.service.d/` keep
applying. Pair a device with `t3 pair`, and see
[background service](../user/background-service.md) for the rest.

A machine that ran the old npm package keeps its state: put its `T3CODE_HOST`
and `T3CODE_PORT` from `~/.config/t3code/service.env` into the new
`service.env` instead, and install as above, which replaces the unit and
restarts the service.
Then remove the old `t3code-*` helpers from `~/.local/bin`,
`~/.local/share/t3code-helpers` and `runtime/builds` in the state folder.

## Updating

Clients offer **Update server** whenever Forgejo holds a release newer than
the server: the server checks the package index every few minutes and reports
it as `availableUpdateVersion`. The update is upstream's: the server stages
and checks the new archive, the service launcher switches to it, and a failed
start restores the database snapshot and the previous version. On the
machine itself, `t3 update` (with `T3CODE_HOME` set as above) does the same.

## Windows desktop

The installer needs MSVC, so it is built on the Windows machine and driven from
this checkout over SSH. Release it with the version of the server package
published from the same commit:

```bash
export PACKAGE_FOGEJO_TOKEN_FILE="$HOME/.config/local_packager/forgejo-token"
scripts/t3code-desktop-release --version 0.0.45-forgejo.14 --ref COMMIT
# Or build without publishing; the installer stays in the printed directory.
scripts/t3code-desktop-release --version 0.0.45-forgejo.14 --build-only
```

The script sends a source archive of the commit to `C:\t3code-build`, builds
there, checks that the update manifest describes the installer it got back,
and uploads both. `T3CODE_WINDOWS_BUILD_HOST` (default `wsl_worker`) is an SSH
host inside WSL on that machine: Windows programs started from WSL run
natively, so no SSH server is needed on Windows itself. The machine needs the
[Windows installer prerequisites](./00_development.md#windows-installer-prerequisites)
and Node; the WSL runtime archive is not bundled, so this build cannot host WSL
projects.

The feed is the generic package `t3-desktop`, version `win-x64`, which holds
`latest.yml` and the installer it names. Forgejo never overwrites a package
file, so a release uploads the new installer, replaces the manifest, and then
removes the previous installer. An installed app polls the feed and updates
itself; a build made before the feed existed is replaced by running the new
installer once. Builds are unsigned, so SmartScreen warns on a manual install.

## Android

```bash
scripts/t3code-android-release --version 0.0.45-forgejo.15 --ref COMMIT
```

Builds on this machine, for `arm64` only, and replaces one APK at a fixed
address: the generic package `t3-android`, version `arm64`, file `t3-code.apk`.
Install it from that address on the phone. Forgejo reports the file's
modification time, which an updater that tracks a direct APK link (such as
Obtainium) can use to notice a new build.

The build is the `preview` variant (`com.t3tools.t3code.preview`), so it
installs beside the store app, and it has over-the-air updates off: those come
from upstream's Expo project and would replace this build's code. Push
notifications need a Firebase project and relay of your own and are not set up.

It needs a JDK 17 as `jdk/` and an Android SDK as `sdk/` under
`~/.local/share/android-build` (platforms 36 and 37.0, build-tools 36.0.0 and
37.0.0, NDK 27.1.12297006, CMake 3.30.5), and the signing keystore
`release.keystore` (alias `t3code`) with `keystore-password` under
`~/.config/t3code-android`. Keep a copy of both keystore files: Android only
updates an installed app with a build signed by the same key.

Every release builds a fresh tree, so files from an older commit cannot reach
the APK. Install `ccache` (`sudo apt install ccache`) to keep that from meaning
a full native compile each time: the script uses it when present, along with
Gradle's build cache, and runs the build at low priority. The first build after
installing it, or after a dependency bump, is still a full compile: about five
minutes here, against two with a warm cache.

A build needs about 18 GB of memory at its peak: Gradle, the Kotlin daemon and
up to 28 compilers at once. This VM uses Hyper-V dynamic memory and shares the
PC with WSL, so it grows that far only when the host has the memory free. Start
an Android build only while WSL is idle, which it may not be right after
`release:forgejo` finishes the desktop build there. A build that could not get
the memory has pushed the VM into swap and frozen it until a hard reset.
`autoMemoryReclaim=gradual` in `.wslconfig` makes WSL give memory back after
its own builds.
