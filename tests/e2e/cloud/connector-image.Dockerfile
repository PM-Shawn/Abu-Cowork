# The connector image the cloud specs run their stdio connectors in (tests/e2e/cloud/cloudHelpers.ts
# builds it as `abu-connector:e2e`, with the repository root as context and the bundled spec
# connector as the build context `connector`). It has the layout of the release image
# server/image/connector.Dockerfile that envd and the Docker driver read: envd as the image
# supervisor (0:0), the task user `abu` (1000:1000) who runs each connector, and the connector
# kind. It leaves out the language tools and the proxy settings, which no spec connector uses.
# The builder stage is the one of task-image.Dockerfile, so both images share its build cache.
FROM rust:1.97-alpine@sha256:3c38f3f82c2f3d73da3b38e18d279393a04cb43ddded0e35088a8c3324d40900 AS builder
RUN apk add --no-cache musl-dev proot
WORKDIR /src
COPY server/envd/ ./
RUN cargo build --locked --release --bin envd

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
LABEL org.abu.isolated-accounts="1"
COPY --from=builder /src/target/release/envd /usr/local/bin/envd
RUN usermod -l abu -d /home/abu -m node && groupmod -n abu node && \
    install -d -o abu -g abu /workspace /home/abu/.local && install -d /opt/abu-skills && \
    printf 'connector\n' > /opt/abu-env-kind
COPY --from=connector report-connector.mjs /opt/abu-test/report-connector.mjs
ENV HOME=/home/abu
USER 0:0
WORKDIR /
ENTRYPOINT ["/usr/local/bin/envd"]
