#!/usr/bin/env bash
# Assembles the server release of both processors on a Linux x64 machine, for cloud-environment.yml.
# In:  .agent/programs (abu-envctl-<cpu>, abu-link-native.linux-<cpu>-gnu.node), .agent/images (the
#      rootfs archives, the WSL root file systems and <kind>-<cpu>.oci.tar), DOWNLOAD_BASE, REGISTRY
#      and ABU_RELEASE_SIGNING_KEY.
# Out: .agent/release and .agent/server-images/server-<cpu>.oci.tar.
set -euo pipefail

version=$(node -p 'require("./package.json").version')
image_version=$(node -p '"v" + require("./package.json").version.replaceAll("-", "-h").replaceAll(".", "-d")')
registry=${REGISTRY,,}
images=.agent/images
out=.agent/server-images
export ABU_DOWNLOAD_BASES="$DOWNLOAD_BASE,$DOWNLOAD_BASE"

mkdir -p "$out" .agent/guests
sed -n 's/^ *- location: //p' server/install/lima-abu.yaml | while read -r url; do
  curl -fsSL --retry 5 --proto '=https' --proto-redir '=https' -o ".agent/guests/${url##*/}" "$url"
done

# An assets folder with the files of the named processors; release-server.mjs packages those it finds.
assets() {
  local folder=.agent/assets-$1 cpu
  shift
  mkdir "$folder"
  ln .agent/guests/* "$folder/"
  for cpu in "$@"; do
    ln "$images/abu-task-$version-linux-$cpu-rootfs.tar.zst" "$images/abu-connector-$version-linux-$cpu-rootfs.tar.zst" \
      "$images/abu-wsl-debian12-$cpu.tar.gz" "$folder/"
  done
}

package() {
  node scripts/release-server.mjs --arch "$1" --envctl ".agent/programs/abu-envctl-$1" \
    --link-native ".agent/programs/abu-link-native.linux-$1-gnu.node" --assets ".agent/assets-$2"
}

digest() {
  skopeo inspect --format '{{.Digest}}' "oci-archive:$1"
}

docker buildx create --driver docker-container --driver-opt image=moby/buildkit@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c --use
containers='{}'
for cpu in arm64 x64; do
  assets "$cpu" "$cpu"
  package "$cpu" "$cpu"
  case "$cpu" in x64) platform=linux/amd64 ;; arm64) platform=linux/arm64 ;; esac
  task=$registry/abu-task@$(digest "$images/task-$cpu.oci.tar")
  connector=$registry/abu-connector@$(digest "$images/connector-$cpu.oci.tar")
  docker buildx build -f server/docker/server.Dockerfile --platform "$platform" --provenance=false \
    --build-context release=.agent/release --build-arg "ABU_VERSION=$version" \
    --build-arg "ABU_ENV_IMAGE_VERSION=$image_version" \
    --build-arg "ABU_TASK_IMAGE=$task" --build-arg "ABU_CONNECTOR_IMAGE=$connector" \
    --output "type=oci,dest=$out/server-$cpu.oci.tar" server/docker
  containers=$(jq -c --arg cpu "$cpu" --arg task "$task" --arg connector "$connector" \
    --arg server "$registry/abu-server@$(digest "$out/server-$cpu.oci.tar")" \
    '.[$cpu] = { server: $server, task: $task, connector: $connector }' <<< "$containers")
  [ "$cpu" != arm64 ] || ln ".agent/release/abu-server-$version-linux-arm64.tar.zst" .agent/
  rm -r .agent/release ".agent/assets-$cpu"
done

# The signed manifest names the images of both processors.
assets both x64 arm64
ln ".agent/abu-server-$version-linux-arm64.tar.zst" .agent/assets-both/
printf '%s\n' "$containers" > .agent/assets-both/containers.json
package x64 both
