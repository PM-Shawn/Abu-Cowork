#!/bin/sh

fail() { printf '%s\n' "$*" >&2; exit 1; }

version_at_least() {
  awk -v have="$1" -v need="$2" 'BEGIN {
    split(have, h, /[.-]/); split(need, n, /[.-]/)
    exit !((h[1]+0 > n[1]+0) || (h[1]+0 == n[1]+0 && h[2]+0 >= n[2]+0))
  }'
}

check_hardware() {
  os=$1 cores=$2 memory=$3 total=$4 available=$5 version=$6 cgroup=$7 host_checked=$8
  failed=0
  if [ "$cores" -lt 2 ]; then printf '处理器需要至少 2 核，目前 %s 核\n' "$cores" >&2; failed=1; fi
  if [ "$total" -lt 37 ]; then printf '磁盘总容量需要至少 37 GiB，目前 %s GiB\n' "$total" >&2; failed=1; fi
  if [ "$available" -lt 15 ]; then printf '磁盘剩余空间需要至少 15 GiB，目前 %s GiB\n' "$available" >&2; failed=1; fi
  case "$os" in
    Linux)
      if [ "$host_checked" = no ] && [ "$memory" -lt 3584 ]; then
        printf '内存需要至少 3.5 GiB，目前 %s MiB\n' "$memory" >&2; failed=1
      fi
      if ! version_at_least "$version" 5.14; then printf 'Linux 内核需要至少 5.14，目前 %s\n' "$version" >&2; failed=1; fi
      if [ "$cgroup" != yes ]; then printf '需要 cgroup v2，目前未启用\n' >&2; failed=1; fi
      ;;
    Darwin)
      if [ "$memory" -lt 5632 ]; then printf '内存需要至少 5.5 GiB，目前 %s MiB\n' "$memory" >&2; failed=1; fi
      if ! version_at_least "$version" 13.5; then printf 'macOS 需要至少 13.5，目前 %s\n' "$version" >&2; failed=1; fi
      ;;
  esac
  return "$failed"
}

verify_manifest() {
  if [ "${os:-Linux}" = Darwin ]; then
    printf '%s\n' "$ssh_signer" > "$1/allowed-signers"
    if ! ssh-keygen -Y verify -f "$1/allowed-signers" -I abu-release -n abu-release \
      -s "$1/latest.json.sshsig" < "$1/latest.json" > /dev/null 2>&1; then
      fail 'latest.json 签名验证失败'
    fi
    return
  fi
  printf '%s' "$public_key" | openssl base64 -d -A > "$1/release-key.der"
  if ! openssl pkeyutl -verify -pubin -keyform DER -inkey "$1/release-key.der" -rawin \
    -in "$1/latest.json" -sigfile "$1/latest.json.sig" > /dev/null 2>&1; then
    fail 'latest.json 签名验证失败'
  fi
}

verify_file() {
  expected=$(manifest_field "$2" sha256)
  size=$(manifest_field "$2" size)
  bytes=$(wc -c < "$1")
  [ "$bytes" -eq "$size" ] || fail "文件大小校验失败：$2"
  if [ "${os:-Linux}" = Darwin ]; then
    actual=$(shasum -a 256 "$1" | awk '{print $1}')
  else
    actual=$(openssl dgst -sha256 -r "$1" | awk '{print $1}')
  fi
  [ "$actual" = "$expected" ] || fail "SHA-256 校验失败：$2"
}

manifest_field() {
  if [ "${os:-Linux}" = Darwin ]; then
    /usr/bin/ruby -Ku -rjson -e 'data = JSON.parse(File.read(ARGV[0])); puts(ARGV[1].empty? ? data.fetch(ARGV[2]) : data.fetch("files").fetch(ARGV[1]).fetch(ARGV[2]))' \
      "$work/latest.json" "$1" "$2"
  else
    jq -er --arg name "$1" --arg field "$2" 'if $name == "" then .[$field] else .files[$name][$field] end' "$work/latest.json"
  fi
}

fetch() {
  curl --fail --silent --show-error --location --proto '=https,http' "$1" -o "$2"
}

mirror_candidate() (
  label=$1 address=$2
  mkdir "$work/$label"
  curl -fsSL --max-time 3 --proto '=https,http' "$address/latest.json" -o "$work/$label/latest.json"
  signature=latest.json.sig
  [ "$os" != Darwin ] || signature=latest.json.sshsig
  curl -fsSL --max-time 3 --proto '=https,http' "$address/$signature" -o "$work/$label/$signature"
  verify_manifest "$work/$label"
  if ln -sn "$label" "$work/winner" 2>/dev/null; then :; fi
)

select_mirror() {
  case "${ABU_MIRROR:-}" in
    cn) mirror_candidate cn "$cn_base" ;;
    global) mirror_candidate global "$global_base" ;;
    '')
      mirror_candidate cn "$cn_base" & cn_pid=$!
      mirror_candidate global "$global_base" & global_pid=$!
      if wait "$cn_pid"; then :; fi
      if wait "$global_pid"; then :; fi
      ;;
    *) fail 'ABU_MIRROR 需要设为 cn 或 global' ;;
  esac
  [ -L "$work/winner" ] || fail '无法从下载地址取得有效的 latest.json'
  mirror=$(readlink "$work/winner")
  case "$mirror" in cn) base=$cn_base ;; global) base=$global_base ;; esac
  cp "$work/$mirror/latest.json" "$work/latest.json"
}

download() {
  if [ -n "${ABU_INSTALL_SOURCE:-}" ]; then
    cp "$ABU_INSTALL_SOURCE/$1" "$work/$1"
  else
    fetch "$base/$1" "$work/$1"
  fi
  verify_file "$work/$1" "$1"
}

check_disk() {
  disk=$(df -Pk "$1" | awk 'NR==2 {print int($2/1048576), int($4/1048576)}')
  total=${disk% *}
  available=${disk#* }
}

# runsc starts its sentry and helper programs from gvisor-bin/ beside its own file.
check_gvisor() {
  [ -e "$1/runsc" ] || fail '安装包缺少 runsc，安装已停止'
  if [ ! -d "$1/gvisor-bin" ] || [ -L "$1/gvisor-bin" ]; then fail '安装包缺少 runsc 的 gvisor-bin 目录，安装已停止'; fi
  [ -e "$1/gvisor-bin/gvisor_sentry" ] || fail '安装包缺少 gvisor-bin/gvisor_sentry，安装已停止'
  invalid=$(find "$1/runsc" "$1/gvisor-bin" ! -path "$1/gvisor-bin" \( ! -type f -o ! -perm -0111 -o -perm -0020 -o -perm -0002 \) -print)
  [ -z "$invalid" ] || fail "runsc 的程序文件无效，安装已停止：$invalid"
}

# Reinstallation keeps the existing server directory but always replaces the host tools, so an
# existing version directory may predate the tools of this release. Reads files only.
check_envctl_protocol() {
  server_dir=$1
  if [ ! -d "$server_dir" ]; then server_dir=$work/program; fi
  if [ ! -f "$2/abu-envctl" ] || [ -L "$2/abu-envctl" ] || [ ! -x "$2/abu-envctl" ]; then
    fail '安装包缺少可执行的 abu-envctl，安装已停止'
  fi
  jq -en --slurpfile manifest "$work/latest.json" \
    --slurpfile server "$server_dir/supervisor/envctl-protocol.json" \
    --slurpfile tools "$2/envctl-protocol.json" '
      $manifest[0].envctlProtocol as $version |
      ($manifest | length) == 1 and ($version | type) == "number" and
      $version >= 3 and ($version | floor) == $version and
      $server == [{version: $version}] and $tools == $server
    ' > /dev/null || fail '服务器或 abu-envctl 的协议版本与发布清单不符，安装已停止'
}

# The staged abu-envctl itself answers with the protocol number of the signed manifest.
check_envctl_report() {
  reported=$(runuser -u abu -- "$1/abu-envctl" --protocol-version) || fail '无法读取新版 abu-envctl 的协议编号'
  jq -en --arg reported "$reported" --slurpfile manifest "$work/latest.json" \
    '$reported == ($manifest[0].envctlProtocol | tostring)' > /dev/null ||
    fail '新版 abu-envctl 报告的协议编号与发布清单不符，安装已停止'
}

# The agent of the task image. Every environment starts it from a root-owned copy beside the
# image, mounted read-only over the file in the task's own root file system.
check_envd() {
  if [ ! -f "$1" ] || [ -L "$1" ]; then fail '任务镜像缺少 envd 程序，安装已停止'; fi
  [ "$(head -c 4 "$1" | od -An -tx1 | tr -d ' \n')" = 7f454c46 ] || fail '任务镜像里的 envd 不是 Linux 程序，安装已停止'
}

secure_directory() {
  python3 - "$@" <<'PYTHON'
import os
import sys

parent, name, uid, gid, mode = sys.argv[1:6]
record = sys.argv[6] if len(sys.argv) > 6 else ""
if os.path.islink(parent):
    sys.exit(f"{parent} 是符号链接，安装已停止")
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
base = os.open(parent, flags)
target = os.path.join(parent, name)
created = False
if name not in os.listdir(base):
    os.mkdir(name, 0o700, dir_fd=base)
    created = True
    if record:
        with open(record, "a", encoding="utf-8") as handle:
            handle.write(target + "\n")
if os.path.islink(target):
    sys.exit(f"{target} 是符号链接，安装已停止")
fd = os.open(name, flags, dir_fd=base)
if created:
    os.fchown(fd, int(uid), int(gid))
meta = os.fstat(fd)
if (meta.st_uid, meta.st_gid) != (int(uid), int(gid)):
    sys.exit(f"{target} 的属主或所属组不符合要求，安装已停止")
os.fchmod(fd, int(mode, 8))
PYTHON
}

check_install_paths() {
  python3 - "$@" <<'PYTHON'
import os
import sys

versions_dir, images_dir, tools_dir, release_version, image_version = sys.argv[1:6]
install_dir = os.path.dirname(versions_dir)
data_dir = os.path.dirname(images_dir)
data_parent = os.path.dirname(data_dir)
dirs = [
    os.path.dirname(install_dir),
    install_dir,
    os.path.join(install_dir, "bin"),
    versions_dir,
    tools_dir,
    os.path.join(versions_dir, release_version),
    data_parent,
    data_dir,
    images_dir,
    os.path.join(data_dir, "envs"),
    os.path.join(data_dir, "home"),
    os.path.join(data_dir, "update"),
    os.path.join(data_dir, "workspaces"),
    os.path.join(data_dir, "cloud-folders"),
    os.path.join(images_dir, image_version),
]
if os.path.basename(data_parent) == "lib":
    dirs.insert(0, os.path.dirname(data_parent))
for path in dirs:
    if os.path.islink(path):
        sys.exit(f"{path} 是符号链接，安装已停止")
    if os.path.exists(path) and not os.path.isdir(path):
        sys.exit(f"{path} 不是目录，安装已停止")
# abu-envctl runs as root from this directory and refuses to start when another account can replace its programs.
install_parent = os.path.dirname(install_dir)
if os.path.exists(install_parent):
    meta = os.stat(install_parent)
    if meta.st_uid != os.geteuid() or (meta.st_mode & 0o022 and not meta.st_mode & 0o1000):
        sys.exit(f"其他账户可以更改 {install_parent} 里的文件，安装已停止。请先运行 sudo chown root:root {install_parent} 和 sudo chmod 755 {install_parent}，再重新安装")
envd_path = os.path.join(images_dir, image_version, "envd")
if os.path.islink(envd_path):
    sys.exit(f"{envd_path} 是符号链接，安装已停止")
if os.path.exists(envd_path) and not os.path.isfile(envd_path):
    sys.exit(f"{envd_path} 不是普通文件，安装已停止")
for link_name in ("current", "previous", "installed-tools", "previous-tools", "install-trial"):
    link_path = os.path.join(install_dir, link_name)
    if os.path.exists(link_path) and not os.path.islink(link_path):
        sys.exit(f"{link_path} 不是符号链接，安装已停止")
PYTHON
}

resolve_existing_version() {
  python3 - "$@" <<'PYTHON'
import os
import sys

link, versions_dir = sys.argv[1], sys.argv[2]
raw = os.readlink(link)
target = raw if os.path.isabs(raw) else os.path.normpath(os.path.join(os.path.dirname(link), raw))
versions_norm = os.path.normpath(versions_dir)
if (
    not os.path.exists(versions_norm)
    or os.path.islink(versions_norm)
    or os.path.dirname(target) != versions_norm
    or os.path.islink(target)
    or not os.path.isdir(target)
    or os.path.realpath(target) != os.path.join(os.path.realpath(versions_norm), os.path.basename(target))
):
    sys.exit(1)
print(target)
PYTHON
}

check_account_record() {
  awk -F: -v gid="$1" -v low="$2" -v high="$3" '
    $1 == "abu" && $3 >= low && $3 <= high && $3 > 0 && $4 == gid && gid > 0 &&
      $6 == "/var/lib/abu/home" && $7 == "/usr/sbin/nologin" { valid++ }
    END { exit !(valid == 1 && NR == 1) }'
}

check_account() {
  uid_range=$(awk '$1=="SYS_UID_MIN"{low=$2} $1=="SYS_UID_MAX"{high=$2} $1=="UID_MIN"{regular=$2}
    END {print low ? low : 101, high ? high : regular-1}' /etc/login.defs)
  getent passwd abu | check_account_record "$(getent group abu | cut -d: -f3)" "${uid_range% *}" "${uid_range#* }" ||
    fail 'abu 需要使用系统账户 UID、abu 主组、/var/lib/abu/home 和 /usr/sbin/nologin'
  getent passwd | awk -F: -v uid="$(id -u abu)" '$3 == uid {count++; account=$1} END {exit !(count == 1 && account == "abu")}' ||
    fail 'abu 的 UID 需要由该账户单独使用'
}

project_quota_unavailable() {
  printf '%s\n' '数据目录所在的文件系统没有启用项目配额（prjquota），无法给每个任务单独限制磁盘用量。安装照常继续。'
}

enable_project_quota() {
  data_target=${1:-/var/lib/abu}
  filesystem=$(findmnt -n -o FSTYPE -T "$data_target")
  options=$(findmnt -n -o OPTIONS -T "$data_target")
  case ",$options," in *,prjquota,*|*,pquota,*) return ;; esac
  target=$(findmnt -n -o TARGET -T "$data_target")
  case "$filesystem" in
    ext4)
      device=$(findmnt -n -o SOURCE -T "$data_target")
      features=$(tune2fs -l "$device" | awk '/^Filesystem features:/ {print $0}')
      case " $features " in *' project '*) ;; *) project_quota_unavailable; return ;; esac
      case " $features " in *' quota '*) ;; *) project_quota_unavailable; return ;; esac
      mount -o remount,prjquota "$target"
      ;;
    xfs) printf '%s\n' 'XFS 项目配额将在服务器重启后启用。' ;;
    *) project_quota_unavailable; return ;;
  esac
  mount_unit=$(systemd-escape --path --suffix=mount "$target")
  dropin="/etc/systemd/system/$mount_unit.d"
  install -d -m 0755 "$dropin"
  printf '[Mount]\nOptions=%s,prjquota\n' "$options" > "$work/project-quota.conf"
  install -m 0644 "$work/project-quota.conf" "$dropin/abu-project-quota.conf"
}

print_pairing() {
  status=$("$@" status --wait)
  if [ "$os" = Darwin ]; then
    devices=$(printf '%s' "$status" | /usr/bin/ruby -Ku -rjson -e 'puts JSON.parse(STDIN.read).fetch("devices")')
  else
    devices=$(printf '%s' "$status" | jq -er .devices)
  fi
  if [ "$devices" -eq 0 ]; then
    "$@" pair --print-current
  else
    printf '%s\n' '服务器已有配对设备。需要新的配对码时，请运行 abu pair。'
  fi
}

cleanup_install() {
  for dir in "${staged_images:-}" "${staged_version:-}" "${staged_tools:-}" "${legacy:-}" "${created_image_dir:-}" "${created_version_dir:-}"; do
    # A tool directory becomes permanent as soon as the link `$1` switches to it. A signal may
    # arrive between publishing the link and clearing the variable. dash, bash and the sh of
    # macOS all have -ef.
    # shellcheck disable=SC3013
    if [ -n "$dir" ] && [ ! -L "$dir" ] && [ -d "$dir" ] && [ ! "$dir" -ef "$1" ]; then
      rm -r "$dir"
    fi
  done
  if [ -n "${created_envd:-}" ] && [ ! -L "$created_envd" ] && [ -f "$created_envd" ]; then
    rm "$created_envd"
  fi
  if [ -n "${created_dirs:-}" ] && [ -f "$created_dirs" ]; then
    python3 - "$created_dirs" <<'PYTHON'
import os
import sys

with open(sys.argv[1], "r", encoding="utf-8") as handle:
    paths = [line.rstrip("\n") for line in handle if line.rstrip("\n")]
for path in reversed(paths):
    if not os.path.islink(path) and os.path.isdir(path):
        os.rmdir(path)
PYTHON
  fi
  rm -r "$work"
}

prepare_work() {
  staged_images='' staged_version='' staged_tools='' legacy=''
  created_image_dir='' created_version_dir='' created_envd='' created_dirs=''
  work=$(mktemp -d "$1/abu-install.XXXXXXXX")
  created_dirs="$work/created-dirs"
  trap 'cleanup_install /opt/abu/installed-tools' EXIT
  trap 'exit 1' HUP INT TERM
}

stage_tools() {
  staged_tools=$(mktemp -d "$1/.install.XXXXXXXX")
  cp -a "$work/program/supervisor/." "$staged_tools/"
  chmod 0755 "$staged_tools"
  check_gvisor "$staged_tools"
}

check_no_active_update() {
  if [ -L "$1/update/pending" ] || [ -e "$1/update/pending" ] || [ -L "$1/update/activating" ] || [ -e "$1/update/activating" ]; then
    fail '服务器已有更新正在试运行'
  fi
}

install_linux() {
  versions_dir=$1 images_dir=$2 tools_dir=$3
  [ "$(ps -p 1 -o comm=)" = systemd ] || fail '服务器需要 systemd'
  install_dir=$(dirname "$versions_dir")
  data_dir=$(dirname "$images_dir")
  version_dir="$versions_dir/$release_version"
  image_dir="$images_dir/$image_version"

  check_install_paths "$versions_dir" "$images_dir" "$tools_dir" "$release_version" "$image_version"
  check_no_active_update "$data_dir"

  old_dir=
  old_image=
  if [ -L "$install_dir/current" ]; then
    old_dir=$(resolve_existing_version "$install_dir/current" "$versions_dir") || fail '现有版本目录无效'
    [ ! -L "$old_dir/image.env" ] || fail '现有版本目录无效'
    if [ ! -f "$old_dir/image.env" ]; then
      old_image=$(systemctl show abu.service -p Environment --value | tr ' ' '\n' | grep '^ABU_ENV_IMAGE_VERSION=' || true)
      printf '%s\n' "$old_image" | LC_ALL=C grep -Eq '^ABU_ENV_IMAGE_VERSION=[A-Za-z0-9][A-Za-z0-9-]{0,127}$' || fail '无法核对现有环境镜像的版本'
    fi
  fi

  pkg="abu-server-$release_version-linux-$arch.tar.zst"
  task="abu-task-$release_version-linux-$arch-rootfs.tar.zst"
  connector="abu-connector-$release_version-linux-$arch-rootfs.tar.zst"
  for artifact in "$pkg" "$task" "$connector"; do download "$artifact"; done

  mkdir "$work/program"
  tar --zstd -xf "$work/$pkg" --no-same-owner -C "$work/program"
  check_envctl_protocol "$version_dir" "$work/program/supervisor"

  mkdir "$work/task-rootfs" "$work/connector-rootfs"
  tar --zstd -xf "$work/$task" --numeric-owner -C "$work/task-rootfs"
  tar --zstd -xf "$work/$connector" --numeric-owner -C "$work/connector-rootfs"
  # Entries of the task image belong to its task user. The host directories that hold the images belong to root.
  chown root:root "$work/task-rootfs" "$work/connector-rootfs"
  chmod 0755 "$work/task-rootfs" "$work/connector-rootfs"
  check_envd "$work/task-rootfs/usr/local/bin/envd"
  install -o root -g root -m 0755 "$work/task-rootfs/usr/local/bin/envd" "$work/envd"

  getent group abu > /dev/null || groupadd --system abu
  id abu > /dev/null 2>&1 || useradd --system --no-create-home --gid abu --home-dir /var/lib/abu/home --shell /usr/sbin/nologin abu
  check_account

  check_install_paths "$versions_dir" "$images_dir" "$tools_dir" "$release_version" "$image_version"
  check_no_active_update "$data_dir"

  abu_uid=$(id -u abu)
  abu_gid=$(id -g abu)
  secure_directory "$(dirname "$install_dir")" "$(basename "$install_dir")" 0 0 0755 "$created_dirs"
  secure_directory "$install_dir" bin 0 0 0755 "$created_dirs"
  secure_directory "$(dirname "$versions_dir")" "$(basename "$versions_dir")" 0 0 0755 "$created_dirs"
  secure_directory "$(dirname "$tools_dir")" "$(basename "$tools_dir")" 0 0 0755 "$created_dirs"
  secure_directory "$(dirname "$data_dir")" "$(basename "$data_dir")" 0 "$abu_gid" 1770 "$created_dirs"
  secure_directory "$(dirname "$images_dir")" "$(basename "$images_dir")" 0 0 0755 "$created_dirs"
  secure_directory "$data_dir" envs 0 0 0755 "$created_dirs"
  for directory in home update workspaces cloud-folders; do
    secure_directory "$data_dir" "$directory" "$abu_uid" "$abu_gid" 0750 "$created_dirs"
  done
  stage_tools "$tools_dir"
  check_envctl_report "$staged_tools"

  if [ ! -d "$image_dir" ]; then
    staged_images=$(mktemp -d "$images_dir/.install.XXXXXXXX")
    mv "$work/task-rootfs" "$work/connector-rootfs" "$work/envd" "$staged_images/"
    chmod 0755 "$staged_images"
    mv -T "$staged_images" "$image_dir"
    created_image_dir=$image_dir
    staged_images=
  elif [ ! -e "$image_dir/envd" ]; then
    staged_images=$(mktemp -d "$image_dir/.install.XXXXXXXX")
    install -o root -g root -m 0755 "$work/envd" "$staged_images/envd"
    mv -Tf "$staged_images/envd" "$image_dir/envd"
    created_envd="$image_dir/envd"
    rmdir "$staged_images"
    staged_images=
  fi
  printf 'ABU_ENV_IMAGE_VERSION=%s\n' "$image_version" > "$work/program/image.env"
  if [ ! -d "$version_dir" ]; then
    staged_version=$(mktemp -d "$versions_dir/.install.XXXXXXXX")
    cp -a "$work/program/." "$staged_version/"
    chmod 0755 "$staged_version"
    mv -T "$staged_version" "$version_dir"
    created_version_dir=$version_dir
    staged_version=
  fi

  enable_project_quota "$data_dir"
  check_no_active_update "$data_dir"

  if [ -n "$old_dir" ]; then
    if [ -n "$old_image" ] && [ ! -f "$old_dir/image.env" ]; then
      printf '%s\n' "$old_image" > "$old_dir/image.env"
    fi
    if [ ! -L "$install_dir/installed-tools" ]; then
      legacy=$(mktemp -d "$tools_dir/.previous.XXXXXXXX")
      cp -a "$install_dir/bin/." "$legacy/"
      chmod 0755 "$legacy"
      switch_link "$legacy" /opt/abu/installed-tools
      legacy=
    fi
  fi
  # Keep the root helper paths independent of application-managed updates.
  for entry in abu-envctl runsc; do
    printf '%s\n' '#!/bin/sh' 'set -eu' 'tools=/opt/abu/installed-tools' \
      'if [ -L /opt/abu/install-trial ] && [ /opt/abu/current -ef /opt/abu/previous ]; then tools=/opt/abu/previous-tools; fi' \
      "exec \"\$tools/$entry\" \"\$@\"" > "$work/$entry"
    install -m 0755 "$work/$entry" "/opt/abu/bin/.$entry.install"
    mv -Tf "/opt/abu/bin/.$entry.install" "/opt/abu/bin/$entry"
  done
  for entry in node abu-supervisor.mjs; do
    case "$entry" in node) src=$work/program/node/bin/node ;; *) src=$staged_tools/$entry ;; esac
    install -m 0755 "$src" "/opt/abu/bin/.$entry.install"
    mv -Tf "/opt/abu/bin/.$entry.install" "/opt/abu/bin/$entry"
  done
  install -m 0644 "$staged_tools/abu-envctl.service" /etc/systemd/system/abu-envctl.service
  write_service
  systemctl daemon-reload
  systemctl enable abu-envctl.service abu.service
  if [ -n "$old_dir" ] && [ "$old_dir" != "$version_dir" ]; then
    switch_link "$old_dir" /opt/abu/previous
    switch_link "$(readlink /opt/abu/installed-tools)" /opt/abu/previous-tools
    switch_link "$version_dir" /opt/abu/install-trial
    # The inner shell expands its own variable.
    # shellcheck disable=SC2016
    runuser -u abu -- sh -ec 'marker=$(mktemp /var/lib/abu/update/.pending.XXXXXXXX); mv -Tf "$marker" /var/lib/abu/update/pending'
  fi
  trial=no
  if [ -L /opt/abu/install-trial ]; then trial=yes; fi
  switch_link "$staged_tools" /opt/abu/installed-tools
  staged_tools=
  switch_link "$version_dir" /opt/abu/current
  created_image_dir='' created_version_dir='' created_envd='' created_dirs=''
  systemctl enable --now abu-update.socket abu-update-prune.timer
  switch_link /opt/abu/current/bin/abu /usr/local/bin/abu
  if ! start_services; then
    systemctl start abu-install-recovery.service
    fail '服务器服务启动失败'
  fi
  if [ "$trial" = yes ]; then
    if ! timeout 150 sh -ec 'while test -e /var/lib/abu/update/pending; do sleep 1; done'; then
      systemctl start abu-install-recovery.service
      fail '等待新版本就绪超时'
    fi
    [ "$(readlink /opt/abu/current)" = "$version_dir" ] || fail '新版本启动失败，已恢复上一个版本'
    rm /opt/abu/install-trial
  fi
  if [ "$show_pair" = yes ]; then print_pairing abu; else abu status --wait > /dev/null; fi
}

switch_link() {
  ln -sfn "$1" "$2.install"
  mv -Tf "$2.install" "$2"
}

# A service that reached its start limit (5 starts in 10 minutes) refuses to start until its
# count is cleared: an installation or an update clears it first.
start_services() {
  systemctl reset-failed abu.service abu-envctl.service
  systemctl restart abu-envctl.service abu.service
}

write_service() {
  printf '%s\n' '[Unit]' 'Description=Install a verified Abu server update' \
    '[Socket]' 'ListenStream=/run/abu-update.sock' 'SocketGroup=abu' 'SocketMode=0660' 'Accept=yes' 'MaxConnections=1' \
    '[Install]' 'WantedBy=sockets.target' > "$work/abu-update.socket"
  printf '%s\n' '[Unit]' 'Description=Verify and activate the signed Abu release' \
    '[Service]' 'StandardInput=socket' 'StandardOutput=socket' 'StandardError=journal' 'RuntimeMaxSec=30min' \
    'RuntimeDirectory=abu-install' 'RuntimeDirectoryMode=0700' 'RuntimeDirectoryPreserve=yes' \
    'ExecStart=/usr/bin/flock -n /run/abu-install/lock /usr/bin/flock /run/abu-recovery.lock /opt/abu/bin/node /opt/abu/installed-tools/abu-update.mjs' > "$work/abu-update@.service"
  printf '%s\n' '[Unit]' 'Description=Remove older healthy Abu releases' \
    '[Service]' 'Type=oneshot' 'RuntimeDirectory=abu-install' 'RuntimeDirectoryMode=0700' 'RuntimeDirectoryPreserve=yes' \
    'ExecStart=/usr/bin/flock /run/abu-install/lock /usr/bin/flock /run/abu-recovery.lock /opt/abu/bin/node /opt/abu/installed-tools/abu-update.mjs --prune' > "$work/abu-update-prune.service"
  printf '%s\n' '[Timer]' 'OnCalendar=daily' 'Persistent=true' '[Install]' 'WantedBy=timers.target' > "$work/abu-update-prune.timer"
  for unit in abu-update.socket abu-update@.service abu-update-prune.service abu-update-prune.timer; do
    install -m 0644 "$work/$unit" "/etc/systemd/system/$unit"
  done
  install -d -m 0755 /etc/systemd/system/abu-envctl.service.d
  printf '%s\n' '[Unit]' 'OnFailure=abu-install-recovery.service' > "$work/recovery.conf"
  install -m 0644 "$work/recovery.conf" /etc/systemd/system/abu-envctl.service.d/recovery.conf
  printf '%s\n' '[Unit]' 'Description=Recover an interrupted Abu installer trial' \
    '[Service]' 'Type=oneshot' 'ExecStart=/usr/bin/flock /run/abu-recovery.lock /opt/abu/bin/node /opt/abu/bin/abu-supervisor.mjs --restore-install' > "$work/abu-install-recovery.service"
  install -m 0644 "$work/abu-install-recovery.service" /etc/systemd/system/abu-install-recovery.service
  printf '%s\n' \
    '[Unit]' 'Description=Abu server' 'After=network-online.target abu-envctl.service' \
    'Wants=network-online.target' 'Requires=abu-envctl.service' 'OnFailure=abu-install-recovery.service' \
    'StartLimitIntervalSec=600' 'StartLimitBurst=5' \
    '[Service]' 'User=abu' 'Group=abu' 'Type=exec' 'Restart=on-failure' 'RestartSec=5s' 'OOMScoreAdjust=-900' 'KillMode=mixed' \
    'TimeoutStopSec=150s' 'RuntimeDirectory=abu-admin' 'RuntimeDirectoryMode=0750' \
    'ProtectSystem=strict' 'ReadWritePaths=/var/lib/abu /run/abu-admin' 'ProtectHome=true' 'PrivateTmp=true' \
    "Environment=ABU_ADMIN_SOCKET=/run/abu-admin/admin.sock ABU_SUPERVISOR_SYSTEMD=1 ABU_MIRROR=${mirror:-global} HOME=/var/lib/abu/home ABU_ENV_IMAGE_VERSION=$image_version" \
    'EnvironmentFile=-/opt/abu/current/image.env' \
    'ExecStartPre=+/usr/bin/flock /run/abu-recovery.lock /usr/sbin/runuser -u abu -- /opt/abu/bin/node /opt/abu/bin/abu-supervisor.mjs --recover-data' \
    'ExecStartPre=/usr/bin/timeout 30 /bin/sh -c "until /opt/abu/bin/node /opt/abu/bin/abu-supervisor.mjs --probe-envctl; do sleep 1; done"' \
    'ExecStart=/opt/abu/bin/node /opt/abu/bin/abu-supervisor.mjs' \
    'ExecStopPost=+/usr/bin/flock /run/abu-recovery.lock /opt/abu/bin/node /opt/abu/bin/abu-supervisor.mjs --restore-current' \
    '[Install]' 'WantedBy=multi-user.target' > "$work/abu.service"
  install -m 0644 "$work/abu.service" /etc/systemd/system/abu.service
}

check_lima_tree() {
  /usr/bin/ruby -Ku -rfind -e '
    root = File.realpath(ARGV.fetch(0))
    Find.find(root) do |path|
      entry = File.lstat(path)
      if entry.symlink?
        target = File.realpath(path)
        abort "Lima 链接指向安装目录外：#{path}" unless target.start_with?(root + "/") && !File.readlink(path).start_with?("/")
      else
        abort "Lima 文件类型无效：#{path}" unless entry.directory? || (entry.file? && entry.nlink == 1)
      end
    end
    binary = root + "/bin/limactl"
    abort "Lima 程序路径无效" unless File.realpath(binary) == binary && File.file?(binary) && File.executable?(binary)
  ' "$1"
}

prepare_lima_tree() {
  check_lima_tree "$1"
  /usr/bin/ruby -Ku -rfind -e '
    Find.find(ARGV.fetch(0)) do |path|
      entry = File.lstat(path)
      File.lchown(0, 0, path)
      File.chmod(entry.mode & 0755, path) unless entry.symlink?
    end
  ' "$1"
}

install_macos() {
  if [ -z "${SUDO_USER:-}" ] || [ "$SUDO_USER" = root ]; then fail '请以 macOS 登录用户运行安装命令'; fi
  user_home=$(dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | awk '{$1=""; sub(/^ /,""); print}')
  lima_as_user() { sudo -H -u "$SUDO_USER" env "LIMA_HOME=$user_home/.lima" LIMA_SSH_PORT_FORWARDER=false /opt/abu/lima/bin/limactl "$@"; }
  download "lima-darwin-$arch.tar.gz"
  download lima-abu.yaml
  download install.sh
  /usr/bin/ruby -Ku -e '
    ARGV.each do |path|
      Dir.mkdir(path, 0755) unless File.exist?(path) || File.symlink?(path)
      node = File.lstat(path)
      abort "需要 root 管理的目录：#{path}" unless node.directory? && node.uid.zero? && (node.mode & 0022).zero?
    end
  ' /opt /opt/abu
  lima_stage=$(mktemp -d /opt/abu/.lima-install.XXXXXXXX)
  mkdir "$lima_stage/lima"
  tar --no-same-owner --no-same-permissions --no-acls --no-xattrs --no-fflags -xzf "$work/lima-darwin-$arch.tar.gz" -C "$lima_stage/lima"
  prepare_lima_tree "$lima_stage/lima"
  codesign --verify "$lima_stage/lima/bin/limactl"
  /usr/bin/ruby -Ku -rfiddle/import -e '
    source, target = ARGV
    if File.exist?(target) || File.symlink?(target)
      module Darwin
        extend Fiddle::Importer
        dlload Fiddle.dlopen(nil)
        extern "int renamex_np(const char*, const char*, unsigned int)"
      end
      abort "无法替换 Lima 目录" unless Darwin.renamex_np(source, target, 2) == 0
    else
      File.rename(source, target)
    end
  ' "$lima_stage/lima" /opt/abu/lima
  rm -r "$lima_stage"
  /usr/bin/ruby -Ku -ryaml -e '
    config = YAML.safe_load(File.read(ARGV[0]))
    config["cpus"] = Integer(ARGV[1])
    config["memory"] = "#{ARGV[2]}MiB"
    config["disk"] = "#{ARGV[3]}GiB"
    puts YAML.dump(config)
  ' "$work/lima-abu.yaml" "$cores" "$((memory - 2048))" "$vm_disk" > "$work/abu.yaml"
  if [ ! -d "$user_home/.lima/abu" ]; then
    guest_image=$(/usr/bin/ruby -Ku -ryaml -ruri -e '
      arch = ARGV[1] == "arm64" ? "aarch64" : "x86_64"
      image = YAML.safe_load(File.read(ARGV[0])).fetch("images").find { |i| i.fetch("arch") == arch }
      puts File.basename(URI.parse(image.fetch("location")).path)
    ' "$work/abu.yaml" "$arch")
    download "$guest_image"
    install -d -o root -g wheel -m 0755 /opt/abu/images
    install -o root -g wheel -m 0644 "$work/$guest_image" "/opt/abu/images/$guest_image"
    /usr/bin/ruby -Ku -ryaml -e '
      config = YAML.safe_load(File.read(ARGV[0]))
      image = config.fetch("images").find { |i| File.basename(i.fetch("location")) == File.basename(ARGV[1]) }
      config["images"] = [image.merge("location" => ARGV[1])]
      File.write(ARGV[0], YAML.dump(config))
    ' "$work/abu.yaml" "/opt/abu/images/$guest_image"
  fi
  chmod 0755 "$work"
  chmod 0644 "$work/abu.yaml"
  if [ ! -d "$user_home/.lima/abu" ]; then
    lima_as_user create --tty=false --name=abu "$work/abu.yaml"
  fi
  lima_as_user start abu --tty=false
  lima_as_user shell abu sudo env "ABU_MIRROR=$mirror" sh -s -- --host-checked --no-pair < "$work/install.sh"
  lima_as_user stop abu

  case "$SUDO_USER:$user_home" in *[!a-zA-Z0-9_./:-]*) fail 'macOS 用户或家目录包含不支持的字符' ;; esac
  printf '%s\n' '#!/bin/sh' \
    "exec sudo -H -u '$SUDO_USER' env 'LIMA_HOME=$user_home/.lima' /opt/abu/lima/bin/limactl shell abu sudo abu \"\$@\"" > "$work/abu"
  install -m 0755 "$work/abu" /opt/abu/abu
  mkdir -p /usr/local/bin
  ln -shf /opt/abu/abu /usr/local/bin/abu
  printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' '<plist version="1.0"><dict>' \
    '<key>Label</key><string>com.abu.server</string>' "<key>UserName</key><string>$SUDO_USER</string>" \
    "<key>EnvironmentVariables</key><dict><key>HOME</key><string>$user_home</string><key>LIMA_HOME</key><string>$user_home/.lima</string><key>LIMA_SSH_PORT_FORWARDER</key><string>false</string></dict>" \
    '<key>ProgramArguments</key><array><string>/opt/abu/lima/bin/limactl</string><string>start</string><string>abu</string><string>--foreground</string></array>' \
    '<key>ExitTimeOut</key><integer>210</integer>' \
    '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' '</dict></plist>' > "$work/com.abu.server.plist"
  if launchctl print system/com.abu.server > /dev/null 2>&1; then launchctl bootout system/com.abu.server; fi
  install -o root -g wheel -m 0644 "$work/com.abu.server.plist" /Library/LaunchDaemons/com.abu.server.plist
  launchctl bootstrap system /Library/LaunchDaemons/com.abu.server.plist
  attempt=0
  until lima_as_user shell abu true > /dev/null 2>&1; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 120 ] || fail '等待阿布虚拟机启动超时'
    sleep 1
  done
  print_pairing lima_as_user shell abu sudo abu
}

main() {
  set -eu
  umask 022
  cn_base='@ABU_DOWNLOAD_CN@'
  global_base='@ABU_DOWNLOAD_GLOBAL@'
  public_key='@ABU_RELEASE_PUBLIC_KEY@'
  ssh_signer='@ABU_RELEASE_SSH_SIGNER@'
  for setting in "$cn_base" "$global_base" "$public_key" "$ssh_signer"; do
    case "$setting" in ''|*@ABU_*@*) fail '安装命令缺少下载地址或发布公钥，请使用发布版本' ;; esac
  done
  host_checked=no show_pair=yes complete=no
  for arg in "$@"; do
    case "$arg" in
      --host-checked) host_checked=yes ;;
      --no-pair) show_pair=no ;;
      ABU_INSTALL_COMPLETE) complete=yes ;;
      *) fail "未知参数：$arg" ;;
    esac
  done
  [ "$complete" = yes ] || fail '安装命令下载不完整'
  [ "$(id -u)" -eq 0 ] || fail '请使用 sudo 运行安装命令'
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) fail "需要 x86_64 或 ARM64，目前 $(uname -m)" ;; esac
  os=$(uname -s)
  case "$os" in
    Linux)
      cgroup=no
      [ ! -f /sys/fs/cgroup/cgroup.controllers ] || cgroup=yes
      memory=$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)
      cores=$(getconf _NPROCESSORS_ONLN)
      for path in /opt /var/lib; do
        while [ ! -d "$path" ]; do path=$(dirname "$path"); done
        check_disk "$path"
        check_hardware Linux "$cores" "$memory" "$total" "$available" "$(uname -r)" "$cgroup" "$host_checked"
      done
      ;;
    Darwin)
      cores=$(sysctl -n hw.logicalcpu)
      memory=$(($(sysctl -n hw.memsize) / 1048576))
      check_disk /System/Volumes/Data
      check_hardware Darwin "$cores" "$memory" "$total" "$available" "$(sw_vers -productVersion)" no no
      ;;
    *) fail "当前系统不受支持：$(uname -s)" ;;
  esac

  if [ "$os" = Linux ]; then
    install -d -o root -g root -m 0700 /run/abu-install
    exec 9> /run/abu-install/lock
    flock -n 9 || fail '另一个阿布安装命令正在运行'
    if ! command -v jq > /dev/null || ! command -v zstd > /dev/null || ! command -v curl > /dev/null ||
      ! command -v openssl > /dev/null || ! command -v setquota > /dev/null || ! command -v python3 > /dev/null; then
      command -v apt-get > /dev/null || fail '需要提前安装 curl、OpenSSL、jq、zstd 和 quota'
      apt-get update
      apt-get install -y --no-install-recommends curl ca-certificates openssl jq zstd quota python3
    fi
    if [ "$(timedatectl show -p NTPSynchronized --value)" != yes ]; then
      if ! systemctl cat systemd-timesyncd.service > /dev/null 2>&1; then
        apt-get install -y --no-install-recommends systemd-timesyncd
      fi
      systemctl enable --now systemd-timesyncd.service
    fi
    work_parent=/var/lib
  else
    vm_disk=40
    work_parent=/private/var
  fi
  prepare_work "$work_parent"
  if [ -n "${ABU_INSTALL_SOURCE:-}" ]; then
    [ "$os" = Linux ] || fail '本地安装文件需要 Linux'
    cp "$ABU_INSTALL_SOURCE/latest.json" "$ABU_INSTALL_SOURCE/latest.json.sig" "$work/"
    verify_manifest "$work"
  else
    select_mirror
  fi
  release_version=$(manifest_field '' version)
  printf '%s\n' "$release_version" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$' || fail '发布清单的版本号无效'
  image_version=$(manifest_field '' imageVersion)
  printf '%s\n' "$image_version" | LC_ALL=C grep -Eq '^[A-Za-z0-9][A-Za-z0-9-]{0,127}$' || fail '发布清单的环境镜像编号无效'
  for required in "abu-server-$release_version-linux-$arch.tar.zst" \
    "abu-task-$release_version-linux-$arch-rootfs.tar.zst" "abu-connector-$release_version-linux-$arch-rootfs.tar.zst"; do
    manifest_field "$required" size > /dev/null || fail "发布清单缺少本机需要的文件：$required"
  done
  if [ "$os" = Linux ]; then
    install_linux /opt/abu/versions /var/lib/abu/images /opt/abu/host-tools
  else
    install_macos
  fi
  if [ "$show_pair" = yes ]; then printf '%s\n' '使用自己的地址时，请同时转发 7810 端口的 TCP 和 UDP。'; fi
}

main "$@" 'ABU_INSTALL_COMPLETE'
