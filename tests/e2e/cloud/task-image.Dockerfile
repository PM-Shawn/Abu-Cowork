# The task image the cloud specs run their tasks in (tests/e2e/cloud/cloudHelpers.ts builds it as
# `abu-task:e2e`, with the repository root as context). It has the release image's layout from
# server/image/task.Dockerfile: envd starts as the image supervisor (0:0) and runs each task command
# through proot in the task root file system /opt/abu-task as the task user `abu` (1000:1000), who
# owns that whole tree; the browser account `abu-browser` (1001) has its private directories.
# It leaves out the software the release image installs from the Debian snapshot archive and PyPI,
# and Chromium, which no spec uses, so it builds from Docker Hub, crates.io and the Alpine
# repository alone: proot comes from Alpine with its musl loader and libtalloc, which the musl
# loader finds in /usr/local/lib.
FROM rust:1.97-alpine@sha256:3c38f3f82c2f3d73da3b38e18d279393a04cb43ddded0e35088a8c3324d40900 AS builder
RUN apk add --no-cache musl-dev proot
WORKDIR /src
COPY server/envd/ ./
RUN cargo build --locked --release --bin envd

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS task
RUN usermod -l abu -d /home/abu -m node && groupmod -n abu node && \
    install -d /workspace /home/abu/.local /opt/abu-skills /opt/playwright /opt/abu-browser-libs /home/abu-browser && \
    find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /etc/hosts -o -path /etc/hostname -o -path /etc/resolv.conf \) -prune \
        -o -exec chown -h abu:abu {} + -type d ! -perm -u=rwx -exec chmod u+rwx {} +
COPY --from=builder /src/target/release/envd /usr/local/bin/envd

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
LABEL org.abu.isolated-accounts="1"
COPY --from=builder /lib/ld-musl-*.so.1 /lib/
COPY --from=builder /usr/lib/libtalloc.so.2 /usr/local/lib/
COPY --from=builder /usr/bin/proot /usr/bin/proot
RUN /usr/bin/proot --version && \
    usermod -l abu -d /nonexistent node && groupmod -n abu node && \
    groupadd -g 1001 abu-browser && useradd -u 1001 -g abu-browser -M -d /home/abu-browser abu-browser && \
    install -d -m 0700 -o abu-browser -g abu-browser /home/abu-browser /home/abu-browser/profile \
        /home/abu-browser/downloads /home/abu-browser/runtime && \
    install -d /home/abu/.abu /workspace /opt/abu-skills /opt/playwright && \
    install -d -m 0755 -o abu -g abu /opt/abu-task && \
    ln -s /home/abu-browser/downloads /home/abu/.abu/browser-downloads && \
    printf 'task\n' > /opt/abu-env-kind
COPY --from=task / /opt/abu-task/
COPY --from=builder /src/target/release/envd /usr/local/bin/envd
ENV HOME=/home/abu PATH="/home/abu/.local/bin:${PATH}"
USER 0:0
WORKDIR /
ENTRYPOINT ["/usr/local/bin/envd"]
