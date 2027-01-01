# Docker hosts register runsc with this daemon.json runtime entry:
# "runtimes": {"runsc": {"path": "/opt/abu/bin/runsc", "runtimeArgs": ["--overlay2=none"]}}
FROM rust:1.97-alpine@sha256:3c38f3f82c2f3d73da3b38e18d279393a04cb43ddded0e35088a8c3324d40900 AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY server/envd/ ./
RUN cargo build --locked --release --bin envd

# Every task command runs through proot, which has to know each file call the software of the task
# makes: Node.js and coreutils read a file's state with statx(2), known since proot 5.3.0. Debian
# 12 has 5.1.0, so proot is built from its release and linked statically.
FROM rust:1.97-alpine@sha256:3c38f3f82c2f3d73da3b38e18d279393a04cb43ddded0e35088a8c3324d40900 AS proot
RUN apk add --no-cache make gcc musl-dev linux-headers bsd-compat-headers pkgconf talloc-dev talloc-static
ADD --checksum=sha256:287cfb27f58e100b0153006cb352268225bb9ad9d41d9b52ed56d01a22c13e6f \
    https://github.com/proot-me/proot/archive/refs/tags/v5.5.0.tar.gz /src/proot.tar.gz
RUN tar -xzf /src/proot.tar.gz -C /src --strip-components=1 && \
    LDFLAGS=-static make -C /src/src proot GIT=false WITHOUT_PYTHON=1 && \
    install -D /src/src/proot /out/usr/bin/proot && \
    /out/usr/bin/proot --version && \
    install -D -m 0644 /src/COPYING /out/usr/share/doc/proot/copyright && \
    printf '\n%s\n' 'proot is linked with talloc (LGPL-3.0-or-later, https://talloc.samba.org) and musl (MIT, https://musl.libc.org).' \
        >> /out/usr/share/doc/proot/copyright

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS task
COPY server/image/debian.sources /etc/apt/sources.list.d/debian.sources
COPY server/image/task-requirements.txt /opt/task-requirements.txt
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
# The index pip downloads from during the build; every file is still checked against its hash in task-requirements.txt.
ARG PIP_INDEX_URL=https://pypi.org/simple
# The task user owns every entry of the root file system, `/` included, so dpkg, pip and npm
# can create, replace and remove entries in any directory without privileges. One layer
# installs the software and changes the owner, so the change does not store a second copy.
# The build mounts /proc, /sys, /dev, /etc/hosts, /etc/hostname and /etc/resolv.conf; the
# environment provides its own at run time. The last command of the layer fails the build
# when an entry has another owner or a directory lacks its owner's write permission.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git jq ripgrep zip unzip procps build-essential libreoffice pandoc poppler-utils qpdf \
    ffmpeg fonts-noto-cjk python3 python3-pip python3-venv && \
    python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /opt/task-requirements.txt && \
    npm install --prefix /opt/browser playwright@1.61.1 && /opt/browser/node_modules/.bin/playwright install-deps chromium && \
    ln -s "$(node -p "require('/opt/browser/node_modules/playwright').chromium.executablePath()")" /usr/local/bin/abu-chromium && \
    rm -rf /var/lib/apt/lists/* && \
    usermod -l abu -d /home/abu -m node && groupmod -n abu node && \
    install -d /workspace /home/abu/.local /opt/abu-skills /opt/playwright /opt/abu-browser-libs /home/abu-browser && \
    printf 'APT::Sandbox::User "abu";\nDPkg::Options { "--force-not-root"; };\n' > /etc/apt/apt.conf.d/89abu-user && \
    printf 'Acquire::http::Proxy "http://127.0.0.1:3128";\nAcquire::https::Proxy "http://127.0.0.1:3128";\n' > /etc/apt/apt.conf.d/90abu-proxy && \
    printf '[global]\nproxy = http://127.0.0.1:3128\n' > /etc/pip.conf && \
    printf 'proxy=http://127.0.0.1:3128\nhttps-proxy=http://127.0.0.1:3128\nprefix=/home/abu/.local\n' > /etc/npmrc && \
    git config --system http.proxy http://127.0.0.1:3128 && \
    find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /etc/hosts -o -path /etc/hostname -o -path /etc/resolv.conf \) -prune \
        -o -exec chown -h abu:abu {} + -type d ! -perm -u=rwx -exec chmod u+rwx {} + && \
    ! find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /etc/hosts -o -path /etc/hostname -o -path /etc/resolv.conf \) -prune \
        -o \( ! -user abu -o ! -group abu -o -type d ! -perm -u=rwx \) -print | grep .
COPY --from=builder /src/target/release/envd /usr/local/bin/envd

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
LABEL org.abu.isolated-accounts="1"
COPY server/image/debian.sources /etc/apt/sources.list.d/debian.sources
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN apt-get update && apt-get install -y --no-install-recommends fonts-noto-cjk && \
    npm install --prefix /opt/browser playwright@1.61.1 && \
    /opt/browser/node_modules/.bin/playwright install --with-deps chromium && \
    ln -s "$(node -p "require('/opt/browser/node_modules/playwright').chromium.executablePath()")" /usr/local/bin/abu-chromium && \
    test -x /usr/local/bin/abu-chromium && rm -rf /var/lib/apt/lists/* && \
    usermod -l abu -d /nonexistent node && groupmod -n abu node && \
    groupadd -g 1001 abu-browser && useradd -u 1001 -g abu-browser -M -d /home/abu-browser abu-browser && \
    install -d -m 0700 -o abu-browser -g abu-browser /home/abu-browser /home/abu-browser/profile \
        /home/abu-browser/downloads /home/abu-browser/runtime && \
    install -d /home/abu/.abu /workspace /opt/abu-skills && \
    install -d -m 0755 -o abu -g abu /opt/abu-task && \
    ln -s /home/abu-browser/downloads /home/abu/.abu/browser-downloads && \
    printf 'task\n' > /opt/abu-env-kind
COPY --from=proot /out/ /
COPY --from=task / /opt/abu-task/
COPY --from=builder /src/target/release/envd /usr/local/bin/envd
ENV HOME=/home/abu PATH="/home/abu/.local/bin:/opt/venv/bin:${PATH}" NPM_CONFIG_GLOBALCONFIG=/etc/npmrc \
    HTTP_PROXY=http://127.0.0.1:3128 HTTPS_PROXY=http://127.0.0.1:3128 ALL_PROXY=http://127.0.0.1:3128 NO_PROXY=localhost,127.0.0.1,::1 \
    http_proxy=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128 all_proxy=http://127.0.0.1:3128 no_proxy=localhost,127.0.0.1,::1 NODE_USE_ENV_PROXY=1
USER 0:0
WORKDIR /
ENTRYPOINT ["/usr/local/bin/envd"]
