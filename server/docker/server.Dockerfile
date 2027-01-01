# Build from .agent/release with --build-context release=.agent/release.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ARG TARGETARCH
ARG ABU_VERSION
ADD --checksum=sha256:1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570 https://download.docker.com/linux/debian/gpg /etc/apt/keyrings/docker.asc
RUN chmod 0644 /etc/apt/keyrings/docker.asc \
    && apt-get update && apt-get install -y --no-install-recommends ca-certificates jq zstd \
    && echo 'deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable' > /etc/apt/sources.list.d/docker.list \
    && apt-get update && apt-get install -y --no-install-recommends 'docker-ce-cli=5:28.5.2-1~debian.12~bookworm' \
    && rm -rf /var/lib/apt/lists/* && groupadd --system abu
RUN --mount=type=bind,from=release,target=/release \
    case "$TARGETARCH" in amd64) arch=x64;; arm64) arch=arm64;; *) exit 1;; esac \
    && mkdir -p /opt/abu/current /var/lib/abu /run/abu \
    && tar --zstd -xf "/release/abu-server-${ABU_VERSION}-linux-${arch}.tar.zst" -C /opt/abu/current \
    && rm -r /opt/abu/current/supervisor /opt/abu/current/node \
    && ln -s /usr/local /opt/abu/current/node \
    && ln -s /opt/abu/current/bin/abu /usr/local/bin/abu
COPY <<'ENTRYPOINT' /usr/local/bin/abu-container
#!/bin/sh
set -eu

case "${ABU_TASK_RUNTIME:-}" in
  runsc|runc) ;;
  *) printf '%s\n' 'ABU_TASK_RUNTIME 需要设为 runsc 或 runc。' >&2; exit 1 ;;
esac
export DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT
info=$(docker info --format '{{json .}}')
version=$(printf '%s' "$info" | jq -er '.ServerVersion')
printf '%s' "$version" | jq -Re 'capture("^(?<major>[0-9]+)\\.[0-9]+").major | tonumber >= 26' >/dev/null ||
  { printf 'Docker Engine 需要至少 26.0，目前 %s。\n' "$version" >&2; exit 1; }
printf '%s' "$info" | jq -e --arg runtime "$ABU_TASK_RUNTIME" '.CgroupVersion == "2" and (.Runtimes | has($runtime))' >/dev/null ||
  { printf 'Docker 需要 cgroup v2 和已注册的 %s 运行时。\n' "$ABU_TASK_RUNTIME" >&2; exit 1; }
# runsc keeps a container's writes in its own memory unless Docker starts it with --overlay2=none;
# the last overlay2 flag is the one runsc uses.
[ "$ABU_TASK_RUNTIME" != runsc ] ||
  printf '%s' "$info" | jq -e '[.Runtimes.runsc.runtimeArgs // [] | .[] | select(test("^--?overlay2(=|$)"))] | last == "--overlay2=none"' >/dev/null ||
  { printf '%s\n' 'Docker 登记 runsc 运行时时缺少参数 --overlay2=none。请在 /etc/docker/daemon.json 的 "runtimes" 里给 runsc 加上 "runtimeArgs": ["--overlay2=none"]，然后重启 Docker。' >&2; exit 1; }
export ABU_DATA_DIR="$(node -p 'require("node:path").resolve(process.env.ABU_DATA_DIR || "/var/lib/abu")')"
docker container inspect --format '{{json .}}' "$(hostname)" |
  jq -e --arg volume "${ABU_DATA_VOLUME:-}" --arg directory "${ABU_HOST_DATA_DIR:-}" --arg data "$ABU_DATA_DIR" '
    .HostConfig as $config |
    [.Mounts[] | .Destination as $target | select($data == $target or ($data | startswith(($target | rtrimstr("/")) + "/")))] |
    max_by(.Destination | length) | select(.RW) | .Destination as $target |
    .Type as $type | (if $type == "volume" then .Name else .Source end) as $source |
    select(($type == "volume" and ($source | length) > 0) or ($type == "bind" and ($source | startswith("/")))) |
    select(($volume == "" or ($type == "volume" and $volume == $source)) and
           ($directory == "" or ($type == "bind" and $directory == $source))) |
    any($config.Mounts[]?; .Target == $target and .Source == $source and .Type == $type) or
    any($config.Binds[]? | split(":"); .[0] == $source and .[1] == $target)
  ' >/dev/null ||
  { printf '请为 %s 指定可写的命名卷或宿主绝对路径。\n' "$ABU_DATA_DIR" >&2; exit 1; }
# Let the driver use the inspected mount, including its volume subpath.
unset ABU_DATA_VOLUME ABU_HOST_DATA_DIR

mkdir -p "$HOME"
node /opt/abu/current/bin/abu-docker-update.mjs recover
# Tasks run in the images this server was published with, under the names the driver uses.
for image in "abu-task $ABU_TASK_IMAGE" "abu-connector $ABU_CONNECTOR_IMAGE"; do
  tag="${image%% *}:$ABU_ENV_IMAGE_VERSION"
  [ -z "$(docker image ls --quiet "$tag")" ] || continue
  printf '正在下载 %s\n' "$tag"
  docker pull "${image#* }"
  docker image tag "${image#* }" "$tag"
done
if [ -n "${ABU_DOCKER_TRIAL_VERSION:-}" ] && [ -f "$ABU_DATA_DIR/update/pending" ] &&
   jq -e --arg version "$ABU_DOCKER_TRIAL_VERSION" '.to == $version' "$ABU_DATA_DIR/update/pending" >/dev/null; then
  export ABU_UPDATE_TRIAL=1
fi
(
  if status=$(abu status --wait) && [ "$(printf '%s' "$status" | jq -er .devices)" -eq 0 ]; then
    abu pair --print-current
    printf '%s\n' '使用自己的地址时，请同时转发 7810 端口的 TCP 和 UDP。'
  fi
) &
exec abu daemon
ENTRYPOINT
ARG ABU_ENV_IMAGE_VERSION
ARG ABU_TASK_IMAGE
ARG ABU_CONNECTOR_IMAGE
ENV HOME=/var/lib/abu/home \
    ABU_ENV_IMAGE_VERSION=$ABU_ENV_IMAGE_VERSION ABU_TASK_IMAGE=$ABU_TASK_IMAGE ABU_CONNECTOR_IMAGE=$ABU_CONNECTOR_IMAGE
VOLUME ["/var/lib/abu"]
EXPOSE 7810/tcp 7810/udp
ENTRYPOINT ["/bin/sh", "/usr/local/bin/abu-container"]
