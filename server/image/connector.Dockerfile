FROM rust:1.97-alpine AS builder
ENV RUSTFLAGS="-C target-feature=+crt-static"
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY server/envd/ ./
RUN cargo build --locked --release --bin envd

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git python3 python3-venv pipx && \
    python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir uv && \
    npm install --global bun && rm -rf /var/lib/apt/lists/*
COPY --from=builder /src/target/release/envd /usr/local/bin/envd
RUN usermod -l abu -d /home/abu -m node && groupmod -n abu node && \
    install -d -o abu -g abu /workspace /home/abu/.local && install -d /opt/abu-skills && chown -R abu:abu /opt/venv && \
    printf 'Acquire::http::Proxy "http://127.0.0.1:3128";\nAcquire::https::Proxy "http://127.0.0.1:3128";\n' > /etc/apt/apt.conf.d/90abu-proxy && \
    printf '[global]\nproxy = http://127.0.0.1:3128\n' > /etc/pip.conf && \
    printf 'proxy=http://127.0.0.1:3128\nhttps-proxy=http://127.0.0.1:3128\nprefix=/home/abu/.local\n' > /etc/npmrc && \
    git config --system http.proxy http://127.0.0.1:3128
ENV HOME=/home/abu PATH="/home/abu/.local/bin:/opt/venv/bin:${PATH}" NPM_CONFIG_GLOBALCONFIG=/etc/npmrc \
    HTTP_PROXY=http://127.0.0.1:3128 HTTPS_PROXY=http://127.0.0.1:3128 ALL_PROXY=http://127.0.0.1:3128 NO_PROXY=localhost,127.0.0.1,::1 \
    http_proxy=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128 all_proxy=http://127.0.0.1:3128 no_proxy=localhost,127.0.0.1,::1 NODE_USE_ENV_PROXY=1
USER abu
WORKDIR /home/abu
ENTRYPOINT ["/usr/local/bin/envd"]
