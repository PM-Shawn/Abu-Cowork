# The task image the cloud specs run their tasks in (tests/e2e/cloud/cloudHelpers.ts builds it as
# `abu-task:e2e`, with the repository root as context). It has the release image's environment
# agent and layout: envd built from server/envd as server/image/task.Dockerfile builds it, the task
# user `abu` (1000:1000) owning the root file system, /workspace, /home/abu and /opt/abu-skills.
# It leaves out the software the release image installs from the Debian snapshot archive and PyPI,
# which no spec uses, so it builds from Docker Hub and crates.io alone.
FROM rust:1.97-alpine@sha256:3c38f3f82c2f3d73da3b38e18d279393a04cb43ddded0e35088a8c3324d40900 AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY server/envd/ ./
RUN cargo build --locked --release --bin envd

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN usermod -l abu -d /home/abu -m node && groupmod -n abu node && \
    install -d /workspace /home/abu/.local /opt/abu-skills && \
    find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /etc/hosts -o -path /etc/hostname -o -path /etc/resolv.conf \) -prune \
        -o -exec chown -h abu:abu {} + -type d ! -perm -u=rwx -exec chmod u+rwx {} +
COPY --from=builder --chown=abu:abu /src/target/release/envd /usr/local/bin/envd
ENV HOME=/home/abu PATH="/home/abu/.local/bin:${PATH}"
USER abu
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/envd"]
