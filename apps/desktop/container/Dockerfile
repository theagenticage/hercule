# A Linux machine with a screen, for running and testing the desktop app on a
# machine that has none, such as a headless server or CI. It holds Ubuntu 24.04,
# the libraries Electron needs, a virtual X screen (Xvfb), a small window
# manager (openbox) and a D-Bus session, which `entry.sh` starts. It holds
# GNOME Keyring too, which the keyring smoke test (`e2e/desktop/keyring.test.ts`)
# starts on a D-Bus session of its own. It also holds the repository's pinned
# Node, Bun and pnpm, so a `node_modules` installed on a Linux host runs in it.
# The repository is mounted, never copied into the image: on a Linux host the
# checkout itself, on macOS a copy with its own Linux `node_modules` (`run.ts`).
#
# Build, from the repository root, with the image's script. It names the image
# after everything it is built from (this file and the Bun, pnpm and Playwright
# versions the repository pins), passes those versions in as build arguments,
# and does nothing when the machine has the image already:
#
#   node apps/desktop/container/image.ts ensure
#
# Run a command on the virtual screen with `run.ts` in this folder, which
# builds the image when needed:
#
#   node apps/desktop/container/run.ts -- pnpm test:desktop
#
# It runs the command as the host user so the files it writes are the host
# user's, with a scratch HOME and the default network (never the host's), with
# these flags:
#
# - `--shm-size` is needed because Chromium keeps shared memory in /dev/shm,
#   and Docker's 64 MB default is too small for it.
# - `seccomp=unconfined` lets Chromium create user namespaces, which its sandbox
#   needs. Docker's default profile blocks that, and the release package, which
#   refuses `--no-sandbox`, then aborts at start. The test package runs without
#   the sandbox (see `buildSandboxArgs` in `scripts/packaged-app.ts`), so only
#   tests of the release package need this.
# - The `hercule-desktop-cache` volume keeps what electron-builder downloads
#   (Electron) between runs. Leave it out and each run downloads it again.
#   Playwright's Chromium is in the image itself, not in the volume.
FROM ubuntu:24.04

# Node is pinned here. The other three have no default: `image.ts` passes them
# in from `.bun-version` and `package.json`, so each version is written once in
# the repository, and a build that does not pass them fails at once.
ARG NODE_VERSION=24.14.0
ARG BUN_VERSION
ARG PNPM_VERSION
ARG PLAYWRIGHT_VERSION
RUN test -n "${BUN_VERSION}" && test -n "${PNPM_VERSION}" && test -n "${PLAYWRIGHT_VERSION}" \
    || { echo "Build this image with 'node apps/desktop/container/image.ts ensure', which passes BUN_VERSION, PNPM_VERSION and PLAYWRIGHT_VERSION." >&2; exit 1; }

ENV DEBIAN_FRONTEND=noninteractive \
    electron_config_cache=/cache/electron \
    ELECTRON_BUILDER_CACHE=/cache/electron-builder \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# `/etc/passwd` is writable so that `entry.sh` can add the user the container
# runs as. The container runs as the host user (`--user`), whose ID this image
# does not know, and D-Bus and the keyring refuse to start for an ID that has no
# passwd entry. The image holds nothing private, so this costs nothing.
# The first group is what Electron loads at start. The second is the display:
# Xvfb, openbox, D-Bus, and xprop and ImageMagick's `import`, which find the
# window manager and take screenshots of the whole screen; and a keyring,
# gnome-keyring, with `secret-tool` to look inside it. The third is what the
# toolchain downloads and unpacks with. `binutils` is there for `ar`, which
# fpm runs to build a `.deb`, and `libarchive-tools` (`bsdtar`) and `zstd` for
# the Arch Linux package. Fonts are DejaVu only, so a
# screenshot does not depend on whatever a host has installed.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcups2t64 libdrm2 \
      libgbm1 libgtk-3-0t64 libnotify4 libnss3 libsecret-1-0 libx11-xcb1 \
      libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 libxss1 libxtst6 \
      xvfb openbox dbus dbus-x11 x11-utils imagemagick fonts-dejavu-core \
      gnome-keyring libsecret-tools xdotool \
      ca-certificates curl unzip xz-utils binutils libarchive-tools zstd git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix /cache && chmod 1777 /tmp/.X11-unix && chmod 777 /cache \
    && chmod 666 /etc/passwd

# The image builds for the platform `image.ts` asks for: linux/amd64, or
# linux/arm64 on an arm64 host such as a Mac with Apple silicon. Docker sets
# TARGETARCH to that platform's architecture. Node and Bun spell the two
# architectures differently in their download names.
ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64) node_arch=x64; bun_arch=x64 ;; \
      arm64) node_arch=arm64; bun_arch=aarch64 ;; \
      *) echo "This image builds for amd64 or arm64, not '${TARGETARCH}'. Build it with 'node apps/desktop/container/image.ts ensure'." >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1 \
    && curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${bun_arch}.zip" \
    && unzip -q -j /tmp/bun.zip -d /usr/local/bin && rm /tmp/bun.zip \
    && npm install --global "pnpm@${PNPM_VERSION}"

# The headless Chromium that this Playwright version drives, which the
# repository's `pnpm install` does not download. `--only-shell` leaves out the
# full Chromium: `chromium.launch()` with no options runs headless, and
# Playwright then starts the headless shell, so the full browser would only add
# about 400 MB. Without the shell each run would download it. `--yes` lets npx
# fetch the Playwright CLI, which only runs here, and the cache that npx fills
# is deleted again to keep the image small.
RUN npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --only-shell chromium \
    && chmod -R a+rX "${PLAYWRIGHT_BROWSERS_PATH}" \
    && rm -rf /root/.npm

ENTRYPOINT ["/repo/apps/desktop/container/entry.sh"]
