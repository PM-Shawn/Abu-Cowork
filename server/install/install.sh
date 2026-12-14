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

# Reinstallation keeps the existing server directory but always replaces the host tools.
check_envctl_protocol() {
  server_dir=$1
  if [ ! -d "$server_dir" ]; then server_dir=$work/program; fi
  reported=$(runuser -u abu -- "$2/abu-envctl" --protocol-version) || fail '无法读取新版 abu-envctl 的协议编号'
  jq -en --arg reported "$reported" --slurpfile manifest "$work/latest.json" \
    --slurpfile server "$server_dir/supervisor/envctl-protocol.json" \
    --slurpfile tools "$2/envctl-protocol.json" '
      $manifest[0].envctlProtocol as $version |
      ($manifest | length) == 1 and ($version | type) == "number" and
      $version >= 2 and ($version | floor) == $version and
      $server == [{version: $version}] and $tools == $server and
      $reported == ($version | tostring)
    ' > /dev/null || fail '发布清单、服务器和新版 abu-envctl 的协议编号无效或不一致，安装已停止'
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

parent, name, uid, gid, mode = sys.argv[1:]
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
base = os.open(parent, flags)
created = False
if name not in os.listdir(base):
    os.mkdir(name, 0o700, dir_fd=base)
    created = True
if os.path.islink(os.path.join(parent, name)):
    sys.exit(f"{parent}/{name} 是符号链接，安装已停止")
fd = os.open(name, flags, dir_fd=base)
if created:
    os.fchown(fd, int(uid), int(gid))
meta = os.fstat(fd)
if (meta.st_uid, meta.st_gid) != (int(uid), int(gid)):
    sys.exit(f"{parent}/{name} 的属主或所属组不符合要求，安装已停止")
os.fchmod(fd, int(mode, 8))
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
  filesystem=$(findmnt -n -o FSTYPE -T /var/lib/abu)
  options=$(findmnt -n -o OPTIONS -T /var/lib/abu)
  case ",$options," in *,prjquota,*|*,pquota,*) return ;; esac
  target=$(findmnt -n -o TARGET -T /var/lib/abu)
  case "$filesystem" in
    ext4)
      device=$(findmnt -n -o SOURCE -T /var/lib/abu)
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

install_linux() {
  [ "$(ps -p 1 -o comm=)" = systemd ] || fail '服务器需要 systemd'
  pkg="abu-server-$release_version-linux-$arch.tar.zst"
  task="abu-task-$release_version-linux-$arch-rootfs.tar.zst"
  connector="abu-connector-$release_version-linux-$arch-rootfs.tar.zst"
  for artifact in "$pkg" "$task" "$connector"; do download "$artifact"; done

  getent group abu > /dev/null || groupadd --system abu
  id abu > /dev/null 2>&1 || useradd --system --no-create-home --gid abu --home-dir /var/lib/abu/home --shell /usr/sbin/nologin abu
  check_account

  install -d -o root -g root -m 0755 /opt/abu /opt/abu/bin /opt/abu/versions
  abu_uid=$(id -u abu)
  abu_gid=$(id -g abu)
  secure_directory /var/lib abu 0 "$abu_gid" 1770
  for directory in images envs; do secure_directory /var/lib/abu "$directory" 0 0 0755; done
  for directory in home update workspaces cloud-folders; do
    secure_directory /var/lib/abu "$directory" "$abu_uid" "$abu_gid" 0750
  done
  enable_project_quota

  mkdir "$work/program" "$work/task-rootfs" "$work/connector-rootfs"
  tar --zstd -xf "$work/$pkg" --no-same-owner -C "$work/program"
  tar --zstd -xf "$work/$task" --numeric-owner -C "$work/task-rootfs"
  tar --zstd -xf "$work/$connector" --numeric-owner -C "$work/connector-rootfs"
  # Entries of the task image belong to its task user. The host directories that hold the images belong to root.
  chown root:root "$work/task-rootfs" "$work/connector-rootfs"
  chmod 0755 "$work/task-rootfs" "$work/connector-rootfs"
  check_envd "$work/task-rootfs/usr/local/bin/envd"
  install -o root -g root -m 0755 "$work/task-rootfs/usr/local/bin/envd" "$work/envd"
  image_dir="/var/lib/abu/images/$image_version"
  version_dir="/opt/abu/versions/$release_version"
  install -d -m 0755 /opt/abu/host-tools
  staged_tools=$(mktemp -d /opt/abu/host-tools/.install.XXXXXXXX)
  cp -a "$work/program/supervisor/." "$staged_tools/"
  chmod 0755 "$staged_tools"
  check_gvisor "$staged_tools"
  check_envctl_protocol "$version_dir" "$staged_tools"

  if [ ! -d "$image_dir" ]; then
    staged_images=$(mktemp -d /var/lib/abu/images/.install.XXXXXXXX)
    mv "$work/task-rootfs" "$work/connector-rootfs" "$work/envd" "$staged_images/"
    chmod 0755 "$staged_images"
    mv -T "$staged_images" "$image_dir"
  elif [ ! -e "$image_dir/envd" ]; then
    install -o root -g root -m 0755 "$work/envd" "$image_dir/.envd.install"
    mv -Tf "$image_dir/.envd.install" "$image_dir/envd"
  fi
  printf 'ABU_ENV_IMAGE_VERSION=%s\n' "$image_version" > "$work/program/image.env"
  if [ ! -d "$version_dir" ]; then
    staged_version=$(mktemp -d /opt/abu/versions/.install.XXXXXXXX)
    cp -a "$work/program/." "$staged_version/"
    chmod 0755 "$staged_version"
    mv -T "$staged_version" "$version_dir"
  fi

  old_dir=
  if [ -L /opt/abu/current ]; then
    old_dir=$(readlink -e /opt/abu/current)
    [ "$(dirname "$old_dir")" = /opt/abu/versions ] || fail '现有版本目录无效'
    if [ ! -f "$old_dir/image.env" ]; then
      old_image=$(systemctl show abu.service -p Environment --value | tr ' ' '\n' | grep '^ABU_ENV_IMAGE_VERSION=')
      printf '%s\n' "$old_image" | LC_ALL=C grep -Eq '^ABU_ENV_IMAGE_VERSION=[A-Za-z0-9][A-Za-z0-9-]{0,127}$' || fail '无法核对现有环境镜像的版本'
      printf '%s\n' "$old_image" > "$old_dir/image.env"
    fi
    if [ ! -L /opt/abu/installed-tools ]; then
      legacy=$(mktemp -d /opt/abu/host-tools/.previous.XXXXXXXX)
      cp -a /opt/abu/bin/. "$legacy/"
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
    [ ! -e /var/lib/abu/update/pending ] && [ ! -e /var/lib/abu/update/activating ] || fail '服务器已有更新正在试运行'
    switch_link "$old_dir" /opt/abu/previous
    switch_link "$(readlink /opt/abu/installed-tools)" /opt/abu/previous-tools
    switch_link "$version_dir" /opt/abu/install-trial
    runuser -u abu -- sh -ec 'marker=$(mktemp /var/lib/abu/update/.pending.XXXXXXXX); mv -Tf "$marker" /var/lib/abu/update/pending'
  fi
  trial=no
  if [ -L /opt/abu/install-trial ]; then trial=yes; fi
  switch_link "$staged_tools" /opt/abu/installed-tools
  staged_tools=
  switch_link "$version_dir" /opt/abu/current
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
  [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ] || fail '请以 macOS 登录用户运行安装命令'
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
  host_checked=no show_pair=yes complete=no staged_tools= legacy=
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
  work=$(mktemp -d "$work_parent/abu-install.XXXXXXXX")
  trap 'cleanup_install /opt/abu/installed-tools' EXIT
  trap 'exit 1' HUP INT TERM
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
  if [ "$os" = Linux ]; then install_linux; else install_macos; fi
  if [ "$show_pair" = yes ]; then printf '%s\n' '使用自己的地址时，请同时转发 7810 端口的 TCP 和 UDP。'; fi
}

cleanup_install() {
  # A signal may arrive between publishing either link and clearing its directory.
  for tools_dir in "${staged_tools:-}" "${legacy:-}"; do
    if [ -n "$tools_dir" ] && ! [ "$tools_dir" -ef "$1" ]; then
      rm -r "$tools_dir"
    fi
  done
  rm -r "$work"
}

main "$@" 'ABU_INSTALL_COMPLETE'
