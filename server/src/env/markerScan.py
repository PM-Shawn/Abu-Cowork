import json
import os
import stat
import sys


marker = b"w6-fixture-credential"
root = sys.argv[1]
report = {"files": [], "environments": [], "filesRead": 0, "environmentsRead": 0, "unreadable": []}


def denied(error):
    if not isinstance(error, PermissionError):
        raise error
    report["unreadable"].append(error.filename)


def scan(path, category):
    try:
        with open(path, "rb") as source:
            overlap = b""
            while chunk := source.read(1024 * 1024):
                window = overlap + chunk
                if marker in window:
                    report[category].append(path)
                    break
                overlap = window[-(len(marker) - 1):]
        report[category + "Read"] += 1
    except PermissionError as error:
        denied(error)


# procfs exposes process state and sysfs exposes kernel attributes.
for directory, children, names in os.walk(root, onerror=denied):
    if directory == root:
        children[:] = [name for name in children if name not in ("proc", "sys")]
    for name in names:
        path = os.path.join(directory, name)
        try:
            if stat.S_ISREG(os.lstat(path).st_mode):
                scan(path, "files")
        except PermissionError as error:
            denied(error)

proc = os.path.join(root, "proc")
for pid in os.listdir(proc):
    if pid.isdecimal():
        try:
            scan(os.path.join(proc, pid, "environ"), "environments")
        except ProcessLookupError:
            continue
        except FileNotFoundError:
            continue

print(json.dumps(report))
sys.exit(int(bool(report["files"] or report["environments"])))
