# Custom server packages on Forgejo

The custom `t3` package includes the server CLI and built web client; this npm
workflow installs the server on Linux or downloads its package on other
machines. The Windows desktop app is released to the same Forgejo as an update
feed; see [Windows desktop](#windows-desktop).

The default registry is
`https://git.andrei-homelab.com/api/packages/git-god/npm/`. Override it with
`--registry URL` or `T3CODE_REGISTRY`. Forgejo SSH access is separate from npm
access: create a personal access token with package read/write permission for
publishing (read permission is sufficient for installation). Save it in a file
readable only by your account and set `PACKAGE_FOGEJO_TOKEN_FILE` to its path.
The helper uses a temporary npm authentication file and removes it afterward;
an existing user npmrc is also supported when no token file is supplied.

## Release everything

Clients and servers must speak the same orchestration protocol, so a release
normally covers all three apps under one version:

```bash
export PACKAGE_FOGEJO_TOKEN_FILE="$HOME/.config/local_packager/forgejo-token"
npm run release:forgejo
```

It publishes the server package as below, then runs the
[Windows desktop](#windows-desktop) and [Android](#android) releases from the
same commit with that version. The release runs in the systemd user unit
`t3code-release-<commit>`, so it outlives the terminal or agent session that
started it, and the command returns once the unit is started. Wait for the
outcome with `scripts/t3code-release --wait`, which can be run again from any
later session. The output goes to `~/.local/state/t3code-release/<commit>/log`,
next to the published server artifact.

The server package is published first and never withdrawn. Progress is kept per
commit, so when a client build fails (the Windows machine asleep, say) or the
run stops, running the same command again finishes it under the same version.
To publish a commit again under a new number, remove its state directory first.

## Build and publish

From this checkout, with Node 24 and npm installed:

```bash
export PACKAGE_FOGEJO_TOKEN_FILE="$HOME/.config/local_packager/forgejo-token"
# Build committed source and publish the next numbered release.
npm run publish:forgejo
# Or preview first, retaining an artifact for later publication.
npm run publish:forgejo -- --ref HEAD --output /tmp/t3-package --dry-run
npm run publish:forgejo -- --artifact /tmp/t3-package
```

Without `--ref`, the source checkout must be clean. `--ref HEAD` explicitly
selects committed content, excluding any local edits. The builder uses an
isolated Git snapshot, the pinned package manager and frozen lockfile, and the
existing server/web production build. Versions look like
`0.0.40-forgejo.1`, then `.2`: each upstream base version has its own automatic
counter, selected from the versions already in Forgejo. Source metadata records
the exact commit. The `custom` tag selects the most recently published build,
including when upgrading from the older timestamp-based versions. Registry
lookup failures stop publication. Concurrent publishers can select the same
number; the loser must rebuild against the updated registry, never overwrite.
A dry run does not reserve its number. Without `--output`, the artifact is
retained in a printed temporary directory.
Keep `package.tgz` and `build.json` together for provenance and hash validation.

## Install without this repository

Normal npm works. Set `PACKAGE_FOGEJO_TOKEN_FILE` to a local token file on the
other machine, then run the following in a POSIX shell with Node 24 and npm:

```bash
(
  set -eu
  export NPM_CONFIG_USERCONFIG="$(mktemp)"
  trap 'rm -f "$NPM_CONFIG_USERCONFIG"' EXIT
  printf '//git.andrei-homelab.com/api/packages/git-god/npm/:_authToken=%s\n' \
    "$(cat "$PACKAGE_FOGEJO_TOKEN_FILE")" > "$NPM_CONFIG_USERCONFIG"
  registry='https://git.andrei-homelab.com/api/packages/git-god/npm/'
  npm install --global "$(npm view t3@custom dist.tarball --registry "$registry")"
)
t3 serve
```

This uses Forgejo for the `t3` tarball and your normal registry for its public
dependencies. Repeat the npm installation to update; replace `custom` with an
exact version to pin it. Use a writable npm global prefix or a Node version
manager. npm does not automatically read `PACKAGE_FOGEJO_TOKEN_FILE`; the
snippet creates a temporary registry authentication config from it. If you
already have Forgejo authentication in your npmrc, only the `npm install`
command (with the registry variable) is needed.

This installs the CLI and bundled web interface. `t3 serve` runs in the
foreground; it does not install the Linux user service. The service helper
below preserves the existing service settings and uses a separate state path.

## Download or install the Linux user service

Check out this repository for the small installation helpers; installation does
not build the application or require workspace dependencies. Alternatively,
copy `scripts/t3code-*` and `config/t3code/` preserving their relative layout.
Node and npm must already be available, and the machine must reach Forgejo.
Native dependencies may require platform build tools.

```bash
export PACKAGE_FOGEJO_TOKEN_FILE="$HOME/.config/local_packager/forgejo-token"
node scripts/t3code-forgejo.mjs check
node scripts/t3code-forgejo.mjs download --output /tmp/t3-download
# Installs the selected package, configures and restarts the user service.
node scripts/t3code-forgejo.mjs install --yes
# Or select an exact version:
node scripts/t3code-forgejo.mjs install --yes --version 0.0.40-forgejo.1
```

Downloads resolve `custom` to an exact version first. The installer consumes the
retrieved tarball, while runtime dependencies use the machine's normal npm
registry; it does not redirect public dependency lookups to Forgejo.

New services bind to loopback on port 3773 and use your home directory as the
working directory. For a remotely reachable first install, set `T3CODE_HOST`,
`T3CODE_ORIGIN`, and optionally `T3CODE_PORT` and `T3CODE_WORKDIR`. Existing
`~/.config/t3code/service.env` settings are preserved. New state defaults to
`~/.local/share/t3code`; existing `~/.t3` is not used. Run `t3code-pair DEVICE`
after installation to obtain a device pairing link. To start the user service
at boot, run `sudo scripts/t3code-enable-linger` once.

The unit favors the server over agents, but its memory protection only reaches
it once root grants protection on `user.slice` and the user manager. Upstream's
`t3 service protect` sets that up for the default `t3code.service`; run it
through the installed entry with the variables from `~/.config/t3code/service.env`,
`"$T3CODE_NODE" "$T3CODE_ENTRY" service protect --base-dir "$T3CODE_BASE"`, then
restart the service.

For subsequent updates, use `t3code-update --check`, then `t3code-update`
(prompts before restart) or `t3code-update --yes`. Forgejo is the default;
`t3code-update --npm` explicitly selects upstream npm releases. Finish active work before installation: it
restarts the service, retains older runtimes, and does not automatically undo
database migrations or create a backup.

## A second instance

`--instance NAME` installs a separate T3 server beside the default one, with
its own `~/.config/t3code-NAME/service.env`, `t3code-NAME.service`,
`~/.local/share/t3code-NAME` state and `t3code-NAME-run`, `-pair` and
`-update` helpers; the default instance keeps the unsuffixed names. Its first
install needs a port no other instance uses, and refuses one another
instance's `service.env` names or something already listens on; every install
checks the port and state folder against the other instances again. A named
instance is pinned: it installs only an exact Forgejo version or a source
build, never a tag and never upstream npm.

Builds of another line, such as `dev_v2` for the Trellis instance, are
published under their own tag so the default instance's `custom` never moves
to them:

```bash
npm run publish:forgejo -- --source ../t3code-dev_v2 --tag dev-v2
node scripts/t3code-forgejo.mjs check --version dev-v2   # the newest dev_v2 build
T3CODE_PORT=3774 T3CODE_HOST=100.67.121.9 T3CODE_ORIGIN=https://dev-v2.andrei-homelab.com \
  node scripts/t3code-forgejo.mjs install --yes --instance v2 --version 0.0.44-forgejo.3
t3code-v2-update 0.0.44-forgejo.4    # later updates name the exact version
t3code-v2-pair DEVICE
```

Every install keeps the replaced configuration as `service.env.previous`; when
the restarted service stops or does not answer within 10 minutes, it is put
back and the service restarted with it (a first install is stopped instead).
Startup migrations count toward that wait. A build that already migrated the
database is kept instead, since the previous build cannot use the newer
schema.
`scripts/t3code-install --instance NAME --uninstall` removes a named
instance's service, helpers and configuration and keeps its state folder.

Each package ships the helpers of its commit (`helpers/` in the package, with
`SOURCE_COMMIT`), and a Forgejo install runs the installer the package ships,
so an installer fix takes effect on the update that carries it. The install
then copies those helpers to `~/.local/share/t3code-helpers` (or
`t3code-NAME-helpers`), where `t3code-update` points, so the next update starts
from the latest install rather than from a checkout. A package older than this
installs with the helpers that fetched it.

Upstream 0.0.41 and later ship executable archives, while this fork's Forgejo
channel retains the Node-based npm package and the service helpers above.
Built-in `t3 update` rejects Forgejo builds because it downloads upstream
executable archives. Do not use `t3 service install` to replace the custom
service; use the Forgejo installer above to preserve its settings.

## Updating from the app

The default instance can be updated from a client's **Update server** action.
The installer adds `t3code-self-update`, and `t3code-run` passes it to the
server as `T3CODE_SELF_UPDATE_COMMAND`. The server runs it with the exact
version the client asked for; it checks that Forgejo has that version and then
runs `t3code-update --yes VERSION` in a transient user unit, since the install
restarts the service. A build installed before this existed gains the action
after one more `t3code-update` on the machine.

The server asks the helper every minute which version Forgejo's `custom` tag
points at (`t3code-self-update --latest`) and reports a newer one to its
clients, which then offer it. A client also offers its own version to a server
whose build number is behind it. Named instances do not get the helper: they
are pinned to their own release line, and a client from another line must not
be able to move them.

Any other host can offer the action by setting `T3CODE_SELF_UPDATE_COMMAND`
to its own updater with the same contract: take one exact version, exit zero
once the install is under way outside the service, or exit non-zero with the
reason as the last line of stderr. Given `--latest`, print the newest version
it can install as the last line of stdout.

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
