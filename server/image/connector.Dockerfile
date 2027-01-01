FROM rust:1.97-alpine@sha256:3c38f3f82c2f3d73da3b38e18d279393a04cb43ddded0e35088a8c3324d40900 AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY server/envd/ ./
RUN cargo build --locked --release --bin envd

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
LABEL org.abu.isolated-accounts="1"
COPY server/image/debian.sources /etc/apt/sources.list.d/debian.sources
COPY server/image/connector-requirements.txt /opt/connector-requirements.txt
# The index pip downloads from during the build; every file is still checked against its hash in connector-requirements.txt.
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git python3 python3-venv pipx && \
    python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /opt/connector-requirements.txt && \
    npm install --global bun@1.4.5 && rm -rf /var/lib/apt/lists/*
COPY --from=builder /src/target/release/envd /usr/local/bin/envd
RUN usermod -l abu -d /home/abu -m node && groupmod -n abu node && \
    install -d -o abu -g abu /workspace /home/abu/.local && install -d /opt/abu-skills && chown -R abu:abu /opt/venv && \
    printf 'Acquire::http::Proxy "http://127.0.0.1:3128";\nAcquire::https::Proxy "http://127.0.0.1:3128";\n' > /etc/apt/apt.conf.d/90abu-proxy && \
    printf '[global]\nproxy = http://127.0.0.1:3128\n' > /etc/pip.conf && \
    printf 'proxy=http://127.0.0.1:3128\nhttps-proxy=http://127.0.0.1:3128\nprefix=/home/abu/.local\n' > /etc/npmrc && \
    git config --system http.proxy http://127.0.0.1:3128 && printf 'connector\n' > /opt/abu-env-kind
ENV HOME=/home/abu PATH="/home/abu/.local/bin:/opt/venv/bin:${PATH}" NPM_CONFIG_GLOBALCONFIG=/etc/npmrc \
    HTTP_PROXY=http://127.0.0.1:3128 HTTPS_PROXY=http://127.0.0.1:3128 ALL_PROXY=http://127.0.0.1:3128 NO_PROXY=localhost,127.0.0.1,::1 \
    http_proxy=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128 all_proxy=http://127.0.0.1:3128 no_proxy=localhost,127.0.0.1,::1 NODE_USE_ENV_PROXY=1
USER 0:0
WORKDIR /
ENTRYPOINT ["/usr/local/bin/envd"]
