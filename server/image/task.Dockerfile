# Docker hosts register runsc with this daemon.json runtime entry:
# "runtimes": {"runsc": {"path": "/opt/abu/bin/runsc", "runtimeArgs": ["--overlay2=none"]}}
FROM rust:1.97-alpine@sha256:3c38f3f82c2f3d73da3b38e18d279393a04cb43ddded0e35088a8c3324d40900 AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY server/envd/ ./
RUN cargo build --locked --release --bin envd

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS task
COPY server/image/debian.sources /etc/apt/sources.list.d/debian.sources
COPY server/image/task-requirements.txt /opt/task-requirements.txt
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git jq ripgrep zip unzip procps build-essential libreoffice pandoc poppler-utils qpdf \
    ffmpeg fonts-noto-cjk python3 python3-pip python3-venv && \
    python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /opt/task-requirements.txt && \
    npm install --prefix /opt/browser playwright@1.61.1 && /opt/browser/node_modules/.bin/playwright install-deps chromium && \
    ln -s "$(node -p "require('/opt/browser/node_modules/playwright').chromium.executablePath()")" /usr/local/bin/abu-chromium && \
    rm -rf /var/lib/apt/lists/* && \
    usermod -l abu -d /home/abu -m node && groupmod -n abu node && \
    install -d -o abu -g abu /workspace /home/abu/.local && install -d /opt/abu-skills /opt/playwright /opt/abu-browser-libs /home/abu-browser && \
    find /opt/venv /etc /var/lib/apt /var/cache/apt /var/log/apt /var/lib/dpkg \
        /usr/bin /usr/sbin /usr/lib /usr/share /usr/include \
        \( -path /etc/hosts -o -path /etc/hostname -o -path /etc/resolv.conf \) -prune \
        -o -exec chown -h abu:abu {} + && \
    printf 'APT::Sandbox::User "abu";\nDPkg::Options { "--force-not-root"; };\n' > /etc/apt/apt.conf.d/89abu-user && \
    printf 'Acquire::http::Proxy "http://127.0.0.1:3128";\nAcquire::https::Proxy "http://127.0.0.1:3128";\n' > /etc/apt/apt.conf.d/90abu-proxy && \
    printf '[global]\nproxy = http://127.0.0.1:3128\n' > /etc/pip.conf && \
    printf 'proxy=http://127.0.0.1:3128\nhttps-proxy=http://127.0.0.1:3128\nprefix=/home/abu/.local\n' > /etc/npmrc && \
    git config --system http.proxy http://127.0.0.1:3128

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
LABEL org.abu.isolated-accounts="1"
COPY server/image/debian.sources /etc/apt/sources.list.d/debian.sources
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN apt-get update && apt-get install -y --no-install-recommends proot fonts-noto-cjk && \
    npm install --prefix /opt/browser playwright@1.61.1 && \
    /opt/browser/node_modules/.bin/playwright install --with-deps chromium && \
    ln -s "$(node -p "require('/opt/browser/node_modules/playwright').chromium.executablePath()")" /usr/local/bin/abu-chromium && \
    test -x /usr/local/bin/abu-chromium && rm -rf /var/lib/apt/lists/* && \
    usermod -l abu -d /nonexistent node && groupmod -n abu node && \
    groupadd -g 1001 abu-browser && useradd -u 1001 -g abu-browser -M -d /home/abu-browser abu-browser && \
    install -d -m 0700 -o abu-browser -g abu-browser /home/abu-browser /home/abu-browser/profile \
        /home/abu-browser/downloads /home/abu-browser/runtime && \
    install -d /home/abu/.abu /workspace /opt/abu-skills && \
    ln -s /home/abu-browser/downloads /home/abu/.abu/browser-downloads && \
    printf 'task\n' > /opt/abu-env-kind
COPY --from=task / /opt/abu-task/
COPY --from=builder /src/target/release/envd /usr/local/bin/envd
ENV HOME=/home/abu PATH="/home/abu/.local/bin:/opt/venv/bin:${PATH}" NPM_CONFIG_GLOBALCONFIG=/etc/npmrc \
    HTTP_PROXY=http://127.0.0.1:3128 HTTPS_PROXY=http://127.0.0.1:3128 ALL_PROXY=http://127.0.0.1:3128 NO_PROXY=localhost,127.0.0.1,::1 \
    http_proxy=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128 all_proxy=http://127.0.0.1:3128 no_proxy=localhost,127.0.0.1,::1 NODE_USE_ENV_PROXY=1
USER 0:0
WORKDIR /
ENTRYPOINT ["/usr/local/bin/envd"]
