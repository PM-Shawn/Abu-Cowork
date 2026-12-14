use abu_envctl::{Request, checked_directory, group_allowed};
use std::{fs, os::unix::fs::symlink, path::Path};

#[test]
fn reports_the_embedded_protocol_without_starting_the_service() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_abu-envctl"))
        .arg("--protocol-version").output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let protocol: serde_json::Value = serde_json::from_str(include_str!("../protocol.json")).unwrap();
    assert_eq!(String::from_utf8(output.stdout).unwrap(), format!("{}\n", protocol["version"].as_u64().unwrap()));
}

#[test]
fn protocol_three_keeps_limits_out_of_expected_parameters() {
    let protocol: serde_json::Value = serde_json::from_str(include_str!("../protocol.json")).unwrap();
    let examples = &protocol["examples"];
    for operation in ["status", "recreate", "delete"] {
        let mut request = examples[operation].clone();
        serde_json::from_value::<Request>(request.clone()).unwrap();
        request["expected"]["limits"] = examples["recreate"]["limits"].clone();
        assert!(serde_json::from_value::<Request>(request).is_err());
    }
    assert_eq!(examples["changed"]["recorded"], examples["delete"]["expected"]);
}

#[test]
fn validates_all_identifiers_and_refuses_extra_arguments() {
    for id in ["../x", "a/b", "x\\y", ".", "..", "", "-h", "abc\n", "café"] {
        let request = serde_json::json!({"op":"pause","envId":id});
        assert!(serde_json::from_value::<Request>(request).is_err(), "{id}");
    }
    for json in [
        r#"{"op":"pause","envId":"safe","path":"/etc"}"#,
        r#"{"op":"exec","envId":"safe","cmd":"sh"}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"../v","imageKind":"task","workspace":{"kind":"empty","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","imageKind":"task","workspace":{"kind":"upload","id":"../w"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","imageKind":"task","workspace":{"kind":"other","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","workspace":{"kind":"empty","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","imageKind":"../task","workspace":{"kind":"empty","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
    ] {
        assert!(serde_json::from_str::<Request>(json).is_err(), "{json}");
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"pause","envId":"a-123"}"#).is_ok());
    for op in ["start", "resume", "stop", "delete"] {
        assert!(serde_json::from_value::<Request>(serde_json::json!({"op":op,"envId":"task-1"})).is_ok());
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"create","envId":"task-1","imageVersion":"v1","imageKind":"task","workspace":{"kind":"upload","id":"files"},"memoryBytes":4294967296,"upperBytes":67108864}"#).is_ok());
}

#[test]
fn starts_each_kind_of_environment_from_the_root_file_system_of_its_image() {
    for (kind, rootfs) in [("task", "task-rootfs"), ("connector", "connector-rootfs")] {
        let json = format!(r#"{{"op":"create","envId":"probe-1","imageVersion":"v1","imageKind":"{kind}","workspace":{{"kind":"empty","id":"probe-1"}},"memoryBytes":4294967296,"upperBytes":67108864}}"#);
        let Request::Create { image_kind, .. } = serde_json::from_str::<Request>(&json).unwrap() else { panic!("{json}") };
        assert_eq!(image_kind.rootfs(), rootfs);
    }
}

#[test]
fn protocol_three_replaces_the_legacy_exec_request() {
    let old = r#"{"op":"exec","envId":"a"}"#;
    let current = r#"{"op":"exec","envId":"a","isolatedAccounts":true}"#;
    assert!(serde_json::from_str::<Request>(old).unwrap_err().to_string().contains("isolatedAccounts"));
    assert!(matches!(serde_json::from_str::<Request>(current), Ok(Request::Exec { .. })));
    let protocol: serde_json::Value = serde_json::from_str(include_str!("../protocol.json")).unwrap();
    assert_eq!(protocol["version"], 3);
}

#[test]
fn exec_requires_isolated_accounts() {
    for request in [
        r#"{"op":"exec","envId":"task"}"#,
        r#"{"op":"exec","envId":"task","isolatedAccounts":false}"#,
        r#"{"op":"exec","envId":"task","isolatedAccounts":"true"}"#,
        r#"{"op":"exec","envId":"task","isolatedAccounts":true,"cmd":"sh"}"#,
    ] {
        assert!(serde_json::from_str::<Request>(request).is_err(), "{request}");
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"exec","envId":"task","isolatedAccounts":true}"#).is_ok());
}

#[test]
fn validates_creation_limits_against_host_memory_before_creation() {
    use abu_envctl::{ImageKind, validate_limits};
    for upper in [64 << 20, 20 << 30] {
        validate_limits(ImageKind::Task, 3 << 30, 2 << 30, upper).unwrap();
        validate_limits(ImageKind::Connector, 8 << 30, 1 << 30, upper).unwrap();
    }
    for upper in [0, (64 << 20) - 1, (20 << 30) + 1] {
        assert!(validate_limits(ImageKind::Task, 3 << 30, 2 << 30, upper).is_err());
        assert!(validate_limits(ImageKind::Connector, 8 << 30, 1 << 30, upper).is_err());
    }
    assert!(validate_limits(ImageKind::Task, 3 << 30, 4 << 30, 64 << 20).is_err());
    assert!(validate_limits(ImageKind::Connector, 8 << 30, 4 << 30, 64 << 20).is_err());
}

#[test]
fn memory_requests_accept_only_an_environment_identifier() {
    for request in [
        r#"{"op":"memoryCurrent","envId":"../other"}"#,
        r#"{"op":"memoryCurrent","envId":"safe","path":"memory.max"}"#,
        r#"{"op":"memoryCurrent","envId":"safe","value":10}"#,
        r#"{"op":"memoryCurrent"}"#,
    ] {
        assert!(serde_json::from_str::<Request>(request).is_err());
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"memoryCurrent","envId":"task-1"}"#).is_ok());
}

#[test]
fn usage_requests_name_one_environment_or_one_task_folder() {
    for request in [
        r#"{"op":"usage","envId":"../other"}"#,
        r#"{"op":"usage","workspace":{"kind":"upload","id":"../w"}}"#,
        r#"{"op":"usage","envId":"task-1","path":"/etc"}"#,
        r#"{"op":"usage","workspace":{"kind":"upload","id":"files","path":"/etc"}}"#,
    ] {
        assert!(serde_json::from_str::<Request>(request).is_err(), "{request}");
    }
    assert!(matches!(serde_json::from_str(r#"{"op":"usage","envId":"task-1"}"#).unwrap(),
        Request::Usage { env_id: Some(_), workspace: None }));
    assert!(matches!(serde_json::from_str(r#"{"op":"usage","workspace":{"kind":"cloudFolder","id":"shared"}}"#).unwrap(),
        Request::Usage { env_id: None, workspace: Some(_) }));
}

fn fixture() -> tempfile::TempDir {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&scratch).unwrap();
    tempfile::tempdir_in(scratch).unwrap()
}

fn open(path: &Path) -> fs::File { fs::File::open(path).unwrap() }

/// A walk a task raced either finished or reports the tree changed, which another attempt may get past.
fn finished_or_changed<T>(result: std::io::Result<T>) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(error) => {
            assert!(abu_envctl::retryable(&error), "{error}");
            None
        }
    }
}

#[test]
fn measures_allocated_blocks_once_per_inode_without_following_links() {
    use abu_envctl::allocated_bytes;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let dir = fixture();
    let root = dir.path();
    let sparse = fs::File::create(root.join("sparse")).unwrap();
    sparse.set_len(7 << 30).unwrap();
    fs::hard_link(root.join("sparse"), root.join("link-1")).unwrap();
    fs::hard_link(root.join("sparse"), root.join("link-2")).unwrap();
    fs::create_dir(root.join("private")).unwrap();
    fs::write(root.join("private/data"), vec![1u8; 1 << 20]).unwrap();
    fs::set_permissions(root.join("private"), fs::Permissions::from_mode(0o700)).unwrap();
    let outside = fixture();
    fs::write(outside.path().join("large"), vec![1u8; 4 << 20]).unwrap();
    symlink(outside.path(), root.join("outside")).unwrap();
    let blocks = |path: &str| fs::symlink_metadata(root.join(path)).unwrap().blocks() * 512;
    let expected = ["", "sparse", "private", "private/data", "outside"].iter().map(|path| blocks(path)).sum::<u64>();
    assert_eq!(allocated_bytes(open(root)).unwrap(), expected);
    assert!(expected < (2 << 20));
    assert!(allocated_bytes(open(&root.join("sparse"))).is_err());
}

#[test]
fn skips_entries_a_task_removes_while_the_tree_is_read() {
    use abu_envctl::allocated_bytes;
    use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
    let dir = fixture();
    let root = dir.path().to_path_buf();
    for i in 0..2000 { fs::write(root.join(format!("keep-{i}")), "x").unwrap(); }
    let done = Arc::new(AtomicBool::new(false));
    let churn = {
        let (root, done) = (root.join("build"), done.clone());
        fs::create_dir(&root).unwrap();
        std::thread::spawn(move || {
            while !done.load(Ordering::Relaxed) {
                for i in 0..200 { fs::create_dir_all(root.join(format!("tmp-{i}/inner"))).unwrap(); }
                for i in 0..200 { fs::remove_dir_all(root.join(format!("tmp-{i}"))).unwrap(); }
            }
        })
    };
    for _ in 0..200 { finished_or_changed(allocated_bytes(open(&root))); }
    done.store(true, Ordering::Relaxed);
    churn.join().unwrap();
}

// Review F2: a package manager swaps package directories for links to a local package while the
// folder is measured. Every measurement finishes or reports the tree changed.
#[test]
fn measures_while_a_task_swaps_directories_for_links() {
    use abu_envctl::allocated_bytes;
    use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
    let dir = fixture();
    let root = dir.path().to_path_buf();
    for package in 0..50 {
        let package = root.join("node_modules").join(format!("pkg-{package}"));
        fs::create_dir_all(&package).unwrap();
        for file in 0..20 { fs::write(package.join(format!("{file}.js")), "x").unwrap(); }
    }
    fs::create_dir_all(root.join("packages/local")).unwrap();
    let done = Arc::new(AtomicBool::new(false));
    let churn = {
        let (root, done) = (root.clone(), done.clone());
        std::thread::spawn(move || {
            let mut swaps = 0u64;
            while !done.load(Ordering::Relaxed) {
                let victim = root.join("node_modules").join(format!("pkg-{}", swaps % 50));
                fs::remove_dir_all(&victim).unwrap();
                symlink("../packages/local", &victim).unwrap();
                fs::remove_file(&victim).unwrap();
                fs::create_dir(&victim).unwrap();
                swaps += 1;
            }
            swaps
        })
    };
    for _ in 0..2000 { finished_or_changed(allocated_bytes(open(&root))); }
    done.store(true, Ordering::Relaxed);
    assert!(churn.join().unwrap() > 0);
}

fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
}

fn group(path: &Path) -> u32 {
    use std::os::unix::fs::MetadataExt;
    fs::symlink_metadata(path).unwrap().gid()
}

/// A group this account belongs to other than the one `path` has; an owner may give its entries any such group.
fn other_group(path: &Path) -> u32 {
    let current = group(path);
    // Root may give an entry any group.
    if unsafe { libc::geteuid() } == 0 { return current.wrapping_add(4242); }
    let mut groups = vec![0 as libc::gid_t; 64];
    let count = unsafe { libc::getgroups(groups.len() as libc::c_int, groups.as_mut_ptr()) };
    assert!(count > 0);
    groups.truncate(count as usize);
    groups.into_iter().find(|gid| *gid != current).expect("a second group of this account")
}

#[test]
fn grants_the_group_access_to_entries_of_the_task_account_only() {
    use abu_envctl::grant_access;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let dir = fixture();
    let root = dir.path();
    fs::create_dir_all(root.join("private/deeper")).unwrap();
    fs::write(root.join("private/data"), "data").unwrap();
    fs::write(root.join("private/run.sh"), "#!/bin/sh\n").unwrap();
    for (path, bits) in [("", 0o700), ("private", 0o700), ("private/deeper", 0o500), ("private/data", 0o600), ("private/run.sh", 0o700)] {
        fs::set_permissions(root.join(path), fs::Permissions::from_mode(bits)).unwrap();
    }
    let outside = fixture();
    fs::write(outside.path().join("target"), "outside").unwrap();
    fs::set_permissions(outside.path().join("target"), fs::Permissions::from_mode(0o600)).unwrap();
    symlink(outside.path().join("target"), root.join("private/link")).unwrap();
    let paths = ["", "private", "private/deeper", "private/data", "private/run.sh"];
    let before: Vec<(u32, u32)> = paths.iter().map(|path| (mode(&root.join(path)), group(&root.join(path)))).collect();
    let abu = other_group(root);
    let outside_group = group(&outside.path().join("target"));
    // Entries of another account stay as they are.
    let me = fs::metadata(root).unwrap().uid();
    grant_access(open(root), me.wrapping_add(1), abu).unwrap();
    assert_eq!(paths.map(|path| (mode(&root.join(path)), group(&root.join(path)))).to_vec(), before);
    grant_access(open(root), me, abu).unwrap();
    assert_eq!(paths.map(|path| mode(&root.join(path))), [0o2770, 0o2770, 0o2570, 0o660, 0o760]);
    // A task that gave its entries its own group, or moved them in from elsewhere, gets them back in the abu group.
    assert_eq!(paths.map(|path| group(&root.join(path))), [abu; 5]);
    // The link is neither followed nor changed.
    assert_eq!((mode(&outside.path().join("target")), group(&outside.path().join("target"))), (0o600, outside_group));
}

#[test]
fn adopts_restored_entries_of_the_server_account_for_the_task_account() {
    use abu_envctl::adopt_restored;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let dir = fixture();
    let root = dir.path();
    fs::create_dir(root.join("folder")).unwrap();
    fs::write(root.join("folder/notes"), "notes").unwrap();
    fs::write(root.join("folder/run.sh"), "#!/bin/sh\n").unwrap();
    for (path, bits) in [("", 0o2770), ("folder", 0o2770), ("folder/notes", 0o660), ("folder/run.sh", 0o770)] {
        fs::set_permissions(root.join(path), fs::Permissions::from_mode(bits)).unwrap();
    }
    let outside = fixture();
    fs::write(outside.path().join("target"), "outside").unwrap();
    symlink(outside.path().join("target"), root.join("folder/link")).unwrap();
    let paths = ["", "folder", "folder/notes", "folder/run.sh"];
    let before: Vec<(u32, u32)> = paths.iter().map(|path| (mode(&root.join(path)), group(&root.join(path)))).collect();
    let abu = other_group(root);
    let outside_group = group(&outside.path().join("target"));
    let me = fs::metadata(root).unwrap().uid();
    // Entries the server account does not own stay as they are.
    adopt_restored(open(root), me.wrapping_add(1), me, abu).unwrap();
    assert_eq!(paths.map(|path| (mode(&root.join(path)), group(&root.join(path)))).to_vec(), before);
    adopt_restored(open(root), me, me, abu).unwrap();
    assert_eq!(paths.map(|path| (mode(&root.join(path)), group(&root.join(path)))),
        [(0o2770, abu), (0o2770, abu), (0o660, abu), (0o770, abu)]);
    assert_eq!(paths.map(|path| fs::symlink_metadata(root.join(path)).unwrap().uid()), [me; 4]);
    assert_eq!(group(&outside.path().join("target")), outside_group);
}

#[test]
fn only_a_tree_changed_while_it_is_walked_is_worth_another_attempt() {
    use abu_envctl::{retryable, walk_tree};
    use std::{cell::Cell, io};
    let dir = fixture();
    fs::create_dir(dir.path().join("folder")).unwrap();
    fs::write(dir.path().join("folder/file"), "x").unwrap();
    // A task folder that is gone, a broken binding.json or a failed quotactl: no retry finds it again.
    let missing = checked_directory(dir.path(), "gone").unwrap_err();
    assert!(!retryable(&missing));
    assert!(!retryable(&io::Error::from_raw_os_error(libc::ENOENT)));
    assert!(!retryable(&io::Error::from_raw_os_error(libc::ENOTDIR)));
    let attempts = Cell::new(0);
    let start = || attempts.set(attempts.get() + 1);
    let changed = walk_tree(open(dir.path()), start, |_, _, _| Err(io::Error::from_raw_os_error(libc::ENOENT))).unwrap_err();
    assert!(retryable(&changed), "{changed}");
    // envctl walks a changed tree again at once, three walks in all, before it reports the change.
    assert_eq!(attempts.replace(0), 3);
    let failed = walk_tree(open(dir.path()), start, |_, _, _| Err(io::Error::from_raw_os_error(libc::EIO))).unwrap_err();
    assert!(!retryable(&failed), "{failed}");
    assert_eq!(attempts.get(), 1);
}

#[test]
fn a_walk_never_leaves_the_tree_when_a_task_replaces_a_directory_above_it() {
    use abu_envctl::{Entry, walk_tree};
    use std::{collections::HashSet, os::unix::fs::MetadataExt};
    let dir = fixture();
    let root = dir.path();
    fs::create_dir_all(root.join("a/b/c")).unwrap();
    for name in ["0-first", "1-trigger", "2-after"] { fs::write(root.join("a/b/c").join(name), name).unwrap(); }
    fs::create_dir(root.join("a/b/z-later")).unwrap();
    fs::write(root.join("a/b/z-later/file"), "later").unwrap();
    fs::create_dir(root.join("a/z-later")).unwrap();
    fs::write(root.join("z-last"), "last").unwrap();
    let outside = fixture();
    fs::create_dir(outside.path().join("b")).unwrap();
    fs::create_dir(outside.path().join("z-later")).unwrap();
    for name in ["c", "z-later", "b/c", "b/z-later", "z-later/file", "secret"] {
        let path = outside.path().join(name);
        if !path.exists() { fs::write(path, "outside").unwrap(); }
    }
    let mut outside_inodes = HashSet::new();
    for name in ["", "b", "z-later", "c", "b/c", "b/z-later", "z-later/file", "secret"] {
        outside_inodes.insert(fs::symlink_metadata(outside.path().join(name)).unwrap().ino());
    }
    let mut visited = HashSet::new();
    let mut swapped = false;
    let attempts = std::cell::Cell::new(0);
    let walked = walk_tree(open(root), || attempts.set(attempts.get() + 1), |_, entry, stat| {
        visited.insert(stat.st_ino);
        let trigger = fs::symlink_metadata(root.join("a/b/c/1-trigger")).ok().map(|meta| meta.ino());
        if !swapped && matches!(entry, Entry::File(_)) && Some(stat.st_ino) == trigger {
            swapped = true;
            // The task moves the directory above the walk out of its parent and puts links to an
            // outside folder where both directories were.
            fs::rename(root.join("a/b"), root.join("b-moved")).unwrap();
            fs::rename(root.join("a"), root.join("a-moved")).unwrap();
            symlink(outside.path(), root.join("a")).unwrap();
            symlink(outside.path().join("b"), root.join("a-moved/b")).unwrap();
        }
        Ok(())
    });
    assert!(swapped);
    // The first walk could not return to the directory the task moved away; the next one walked
    // the tree as the task left it.
    walked.unwrap();
    assert_eq!(attempts.get(), 2);
    let stray: Vec<_> = visited.intersection(&outside_inodes).collect();
    assert!(stray.is_empty(), "visited outside entries: {stray:?}");
    // What stays inside the tree is still visited after the move.
    for name in ["b-moved/c/2-after", "b-moved/z-later/file", "z-last"] {
        assert!(visited.contains(&fs::symlink_metadata(root.join(name)).unwrap().ino()), "{name}");
    }
}

#[test]
fn a_project_quota_leaves_room_for_the_task_folder_contents_present_when_the_environment_was_created() {
    use abu_envctl::project_limit_kib;
    assert_eq!(project_limit_kib(20 << 30, 0), 20 << 20);
    assert_eq!(project_limit_kib(64 << 20, 3 << 30), (64 << 10) + (3 << 20));
    assert_eq!(project_limit_kib(64 << 20, 1), (64 << 10) + 1);
}

#[test]
fn an_environment_lock_holds_requests_for_that_environment_and_leaves_the_others_free() {
    use abu_envctl::{EnvLocks, Id};
    use std::{sync::{Arc, mpsc}, time::Duration};
    let locks = Arc::new(EnvLocks::default());
    let one: Id = serde_json::from_str("\"task-1\"").unwrap();
    let two: Id = serde_json::from_str("\"task-2\"").unwrap();
    let held = locks.lock(&one);
    let (sender, received) = mpsc::channel();
    for id in [one.clone(), two.clone()] {
        let (locks, sender) = (locks.clone(), sender.clone());
        std::thread::spawn(move || { let _guard = locks.lock(&id); sender.send(id).unwrap(); });
    }
    assert_eq!(received.recv_timeout(Duration::from_secs(5)).unwrap(), two);
    assert!(received.recv_timeout(Duration::from_millis(200)).is_err());
    drop(held);
    assert_eq!(received.recv_timeout(Duration::from_secs(5)).unwrap(), one);
}

#[test]
fn grant_access_skips_entries_a_task_swaps_for_links_meanwhile() {
    use abu_envctl::grant_access;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
    let dir = fixture();
    let root = dir.path().to_path_buf();
    let outside = fixture();
    fs::create_dir(outside.path().join("closed")).unwrap();
    fs::write(outside.path().join("closed/file"), "outside").unwrap();
    fs::set_permissions(outside.path().join("closed/file"), fs::Permissions::from_mode(0o600)).unwrap();
    fs::set_permissions(outside.path().join("closed"), fs::Permissions::from_mode(0o700)).unwrap();
    let done = Arc::new(AtomicBool::new(false));
    let churn = {
        let (root, outside, done) = (root.clone(), outside.path().join("closed"), done.clone());
        std::thread::spawn(move || {
            let (real, parked, link) = (root.join("d"), root.join("d.real"), root.join("d.link"));
            fs::create_dir(&real).unwrap();
            fs::write(real.join("file"), "task").unwrap();
            while !done.load(Ordering::Relaxed) {
                symlink(&outside, &link).unwrap();
                fs::rename(&real, &parked).unwrap();
                fs::rename(&link, &real).unwrap();
                fs::rename(&real, &link).unwrap();
                fs::rename(&parked, &real).unwrap();
                fs::remove_file(&link).unwrap();
            }
        })
    };
    let me = fs::metadata(&root).unwrap().uid();
    let abu = other_group(&root);
    let outside_group = group(&outside.path().join("closed/file"));
    for _ in 0..2000 { finished_or_changed(grant_access(open(&root), me, abu)); }
    done.store(true, Ordering::Relaxed);
    churn.join().unwrap();
    assert_eq!(mode(&outside.path().join("closed")), 0o700);
    assert_eq!(mode(&outside.path().join("closed/file")), 0o600);
    assert_eq!(group(&outside.path().join("closed/file")), outside_group);
    grant_access(open(&root), me, abu).unwrap();
    assert_eq!((mode(&root.join("d")) & 0o2070, mode(&root.join("d/file")) & 0o060), (0o2070, 0o060));
}

#[test]
fn grant_requests_name_one_environment_or_one_task_folder() {
    for request in [
        r#"{"op":"grantAccess","envId":"../other"}"#,
        r#"{"op":"grantAccess","workspace":{"kind":"upload","id":"../w"}}"#,
        r#"{"op":"grantAccess","envId":"task-1","path":"/etc"}"#,
        r#"{"op":"grantAccess","workspace":{"kind":"upload","id":"files"},"mode":511}"#,
    ] {
        assert!(serde_json::from_str::<Request>(request).is_err(), "{request}");
    }
    assert!(matches!(serde_json::from_str(r#"{"op":"grantAccess","envId":"task-1"}"#).unwrap(),
        Request::GrantAccess { env_id: Some(_), workspace: None }));
    assert!(matches!(serde_json::from_str(r#"{"op":"grantAccess","workspace":{"kind":"cloudFolder","id":"shared"}}"#).unwrap(),
        Request::GrantAccess { env_id: None, workspace: Some(_) }));
}

#[test]
fn adopt_requests_name_one_restored_task_folder() {
    for request in [
        r#"{"op":"adoptRestored"}"#,
        r#"{"op":"adoptRestored","envId":"task-1"}"#,
        r#"{"op":"adoptRestored","workspace":{"kind":"upload","id":"../w"}}"#,
        r#"{"op":"adoptRestored","workspace":{"kind":"upload","id":"files"},"uid":0}"#,
    ] {
        assert!(serde_json::from_str::<Request>(request).is_err(), "{request}");
    }
    assert!(matches!(serde_json::from_str(r#"{"op":"adoptRestored","workspace":{"kind":"cloudFolder","id":"shared"}}"#).unwrap(),
        Request::AdoptRestored { .. }));
}

#[test]
fn reports_cgroup_usage_and_limits_from_the_environment_directory() {
    use abu_envctl::cgroup_state;
    let dir = fixture();
    let cgroup = dir.path();
    for (name, content) in [("memory.current", "16220160\n"), ("memory.max", "4294967296\n"), ("cpu.max", "200000 100000\n"),
        ("pids.max", "1024\n"), ("memory.events", "low 0\nhigh 0\nmax 3\noom 2\noom_kill 1\noom_group_kill 0\n")] {
        fs::write(cgroup.join(name), content).unwrap();
    }
    let state = cgroup_state(cgroup).unwrap();
    assert_eq!(serde_json::to_value(&state).unwrap(), serde_json::json!({
        "bytes": 16220160_u64, "memoryMax": "4294967296", "cpuMax": "200000 100000", "pidsMax": "1024", "oomKills": 1,
    }));
    fs::write(cgroup.join("memory.events"), "low 0\noom 2\n").unwrap();
    assert!(cgroup_state(cgroup).is_err());
    fs::remove_file(cgroup.join("pids.max")).unwrap();
    assert!(cgroup_state(cgroup).is_err());
}

#[test]
fn reads_one_bounded_json_request_and_preserves_trailing_frames() {
    use std::io::{Cursor, Read};
    use abu_envctl::read_request;
    let json = br#"{"op":"exec","envId":"task","isolatedAccounts":true}"#;
    let mut bytes = json.to_vec();
    bytes.resize(4096, b' ');
    bytes.extend_from_slice(b"\nframe");
    let mut reader = Cursor::new(&bytes);
    assert!(matches!(read_request(&mut reader).unwrap(), Request::Exec { .. }));
    let mut tail = Vec::new();
    reader.read_to_end(&mut tail).unwrap();
    assert_eq!(tail, b"frame");
    bytes.insert(4096, b' ');
    for invalid in [bytes.as_slice(), b"\n", json, b"[]\n", b"junk\n"] {
        assert!(read_request(Cursor::new(invalid)).is_err());
    }
}

#[test]
fn checks_directory_identity_and_peer_groups() {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let base = fixture.path().join("envs");
    fs::create_dir(&base).unwrap();
    fs::create_dir(base.join("good")).unwrap();
    symlink(fixture.path(), base.join("bad")).unwrap();
    assert!(checked_directory(&base, "good").is_ok());
    assert!(checked_directory(&base, "bad").is_err());
    assert!(checked_directory(&base, "../envs").is_err());
    assert!(group_allowed(42, 42, &[]));
    assert!(group_allowed(42, 20, &[42]));
    assert!(!group_allowed(42, 20, &[41]));
}

/// root/a/b/d0..d19, each with `files` files of `size` bytes; the inode of each first file with its directory.
fn moving_tree(root: &Path, files: usize, size: usize) -> std::collections::HashMap<u64, usize> {
    use std::os::unix::fs::MetadataExt;
    let mut owner = std::collections::HashMap::new();
    for directory in 0..20 {
        let path = root.join(format!("a/b/d{directory}"));
        fs::create_dir_all(&path).unwrap();
        for file in 0..files { fs::write(path.join(format!("f{file}")), vec![1u8; size]).unwrap(); }
        owner.insert(fs::metadata(path.join("f0")).unwrap().ino(), directory);
    }
    owner
}

// Review W15e finding 1: once the walk is in the first directory below b, the task moves that
// directory to the top and renames b. The walk cannot return to b, so envctl walks the tree again
// at once and measures all of it.
#[test]
fn a_walk_that_cannot_return_to_a_directory_walks_the_tree_again() {
    use abu_envctl::{Entry, allocated_bytes, walk_tree};
    use std::cell::Cell;
    let dir = fixture();
    let root = dir.path();
    let owner = moving_tree(root, 1, 65536);
    let whole = allocated_bytes(open(root)).unwrap();
    let (attempts, mut moved) = (Cell::new(0), false);
    let bytes = walk_tree(open(root), || { attempts.set(attempts.get() + 1); 0u64 }, |total, entry, stat| {
        *total += stat.st_blocks as u64 * 512;
        if !moved && matches!(entry, Entry::File(_)) {
            fs::rename(root.join(format!("a/b/d{}", owner[&stat.st_ino])), root.join("moved")).unwrap();
            fs::rename(root.join("a/b"), root.join("a/bb")).unwrap();
            moved = true;
        }
        Ok(())
    }).unwrap();
    assert!(moved);
    assert_eq!(attempts.get(), 2);
    assert_eq!(bytes, whole);
}

// A task that makes every walk lose a level: after three walks that could not return to a
// directory, envctl reports the tree changed.
#[test]
fn a_tree_that_loses_a_directory_under_every_walk_reports_it_changed() {
    use abu_envctl::{Entry, retryable, walk_tree};
    use std::cell::Cell;
    let dir = fixture();
    let root = dir.path();
    let owner = moving_tree(root, 1, 4096);
    let (attempts, moved_away) = (Cell::new(0), Cell::new(None::<usize>));
    // The task puts the tree back before each walk, so each walk meets the same move.
    let start = || {
        if let Some(directory) = moved_away.take() {
            fs::rename(root.join("a/bb"), root.join("a/b")).unwrap();
            fs::rename(root.join("moved"), root.join(format!("a/b/d{directory}"))).unwrap();
        }
        attempts.set(attempts.get() + 1);
        false
    };
    let error = walk_tree(open(root), start, |moved, entry, stat| {
        if !*moved && matches!(entry, Entry::File(_)) {
            let directory = owner[&stat.st_ino];
            fs::rename(root.join(format!("a/b/d{directory}")), root.join("moved")).unwrap();
            fs::rename(root.join("a/b"), root.join("a/bb")).unwrap();
            moved_away.set(Some(directory));
            *moved = true;
        }
        Ok(())
    }).unwrap_err();
    assert!(retryable(&error), "{error}");
    assert_eq!(attempts.get(), 3);
}

// A build writes and removes files without pause while the folder is measured. Every measurement
// finishes, with no fewer bytes than the folder holds without the build's files and no more than
// it holds with as many of them as the build keeps at once.
#[test]
fn measures_every_time_while_a_task_writes_and_removes_files() {
    use abu_envctl::allocated_bytes;
    use std::sync::{Arc, atomic::{AtomicBool, AtomicU64, Ordering}};
    let dir = fixture();
    let root = dir.path().to_path_buf();
    fs::create_dir_all(root.join("src")).unwrap();
    for file in 0..2000 { fs::write(root.join(format!("src/f{file}")), "x").unwrap(); }
    fs::create_dir(root.join("build")).unwrap();
    let object = |index: u64| root.join(format!("build/obj-{}", index % 50));
    for index in 0..50 { fs::write(object(index), "object").unwrap(); }
    let most = allocated_bytes(open(&root)).unwrap();
    for index in 0..50 { fs::remove_file(object(index)).unwrap(); }
    let least = allocated_bytes(open(&root)).unwrap();
    let (stop, writes) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicU64::new(0)));
    let build = {
        let (root, stop, writes) = (root.clone(), stop.clone(), writes.clone());
        std::thread::spawn(move || {
            let mut index = 0u64;
            while !stop.load(Ordering::Relaxed) {
                let path = root.join(format!("build/obj-{}", index % 50));
                fs::write(&path, "object").unwrap();
                if index % 2 == 1 { fs::remove_file(&path).unwrap(); }
                index += 1;
                writes.store(index, Ordering::Relaxed);
            }
        })
    };
    let measured: Vec<_> = (0..100).map(|_| allocated_bytes(open(&root))).collect();
    stop.store(true, Ordering::Relaxed);
    build.join().unwrap();
    assert!(writes.load(Ordering::Relaxed) > 0);
    let failed: Vec<_> = measured.iter().filter_map(|result| result.as_ref().err()).collect();
    assert!(failed.is_empty(), "{} of 100 measurements failed: {}", failed.len(), failed[0]);
    let bytes: Vec<u64> = measured.into_iter().map(Result::unwrap).collect();
    assert!(bytes.iter().all(|bytes| (least..=most).contains(bytes)), "between {least} and {most}: {bytes:?}");
}

// Review W15e finding 1: a task keeps moving directories out of the tree and back while it is
// measured. A walk that loses a level is walked again; a directory the task moved before the walk
// opened it can be missed, so a measurement finishes with at most the whole tree or reports the
// tree changed.
#[test]
fn measures_at_most_the_whole_tree_or_reports_it_changed_while_a_task_moves_directories() {
    use abu_envctl::allocated_bytes;
    use std::sync::{Arc, atomic::{AtomicBool, AtomicU64, Ordering}};
    let dir = fixture();
    let root = dir.path().to_path_buf();
    moving_tree(&root, 50, 4096);
    let whole = allocated_bytes(open(&root)).unwrap();
    let (stop, rounds) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicU64::new(0)));
    let task = {
        let (root, stop, rounds) = (root.clone(), stop.clone(), rounds.clone());
        std::thread::spawn(move || {
            let mut directory = 0;
            while !stop.load(Ordering::Relaxed) {
                fs::rename(root.join(format!("a/b/d{directory}")), root.join("moved")).unwrap();
                fs::rename(root.join("a/b"), root.join("a/bb")).unwrap();
                std::thread::yield_now();
                fs::rename(root.join("a/bb"), root.join("a/b")).unwrap();
                fs::rename(root.join("moved"), root.join(format!("a/b/d{directory}"))).unwrap();
                directory = (directory + 1) % 20;
                rounds.fetch_add(1, Ordering::Relaxed);
            }
        })
    };
    let mut measured = Vec::new();
    for _ in 0..30 {
        if let Some(bytes) = finished_or_changed(allocated_bytes(open(&root))) { measured.push(bytes); }
    }
    stop.store(true, Ordering::Relaxed);
    task.join().unwrap();
    assert!(rounds.load(Ordering::Relaxed) > 0);
    assert!(measured.iter().all(|bytes| *bytes <= whole), "whole tree {whole}, measured {measured:?}");
}

// Review W15e finding 2: a grant leaves entries that already give the abu group access exactly as
// they are, so their change time stays and a trigger watching the folder sees nothing.
#[test]
fn grant_leaves_entries_that_already_give_the_group_access_untouched() {
    use abu_envctl::grant_access;
    use std::os::unix::fs::{MetadataExt, PermissionsExt, chown};
    let dir = fixture();
    let root = dir.path();
    fs::create_dir(root.join("folder")).unwrap();
    fs::write(root.join("folder/file"), "file").unwrap();
    fs::write(root.join("folder/closed"), "closed").unwrap();
    let abu = other_group(root);
    for (path, bits) in [("", 0o2770), ("folder", 0o2770), ("folder/file", 0o660), ("folder/closed", 0o600)] {
        chown(root.join(path), None, Some(abu)).unwrap();
        fs::set_permissions(root.join(path), fs::Permissions::from_mode(bits)).unwrap();
    }
    let changed_at = |path: &str| {
        let meta = fs::symlink_metadata(root.join(path)).unwrap();
        (meta.ctime(), meta.ctime_nsec())
    };
    let before = ["", "folder", "folder/file"].map(changed_at);
    let closed = changed_at("folder/closed");
    std::thread::sleep(std::time::Duration::from_millis(20));
    let me = fs::metadata(root).unwrap().uid();
    grant_access(open(root), me, abu).unwrap();
    assert_eq!(["", "folder", "folder/file"].map(changed_at), before);
    assert_eq!(mode(&root.join("folder/closed")), 0o660);
    assert_ne!(changed_at("folder/closed"), closed);
}

fn marker(bundle: &Path, name: &str) -> u64 { serde_json::from_slice(&fs::read(bundle.join(name)).unwrap()).unwrap() }

// Review W15e, to be confirmed 1: a usage request that finds the project ID also finds the task
// folder's size, so the size is written first. An environment created again after a restart keeps
// the size measured the first time, whatever the task wrote since.
#[test]
fn writes_the_task_folder_size_before_the_project_id_and_keeps_it() {
    use abu_envctl::record_project;
    let bundle = fixture();
    let bundle = bundle.path();
    let measured = record_project(bundle, 0x4000_0007, 20 << 30, || {
        assert!(!bundle.join("project-id").exists());
        Ok(4096)
    }).unwrap();
    assert_eq!(measured, 4096);
    assert_eq!([marker(bundle, "project-id"), marker(bundle, "workspace-bytes"), marker(bundle, "upper-bytes")], [0x4000_0007, 4096, 20 << 30]);
    assert_eq!(record_project(bundle, 0x4000_0007, 20 << 30, || panic!("measured again")).unwrap(), 4096);
    assert_eq!(marker(bundle, "workspace-bytes"), 4096);
}

// Decision 9: files the server puts in a task folder for the user raise the environment's limit;
// what a task writes there does not.
#[test]
fn an_upload_raises_the_project_limit_and_a_task_write_does_not() {
    use abu_envctl::{add_workspace_bytes, project_limit_kib, record_project};
    let bundle = fixture();
    let bundle = bundle.path();
    assert!(add_workspace_bytes(bundle, 1).is_err());
    record_project(bundle, 7, 64 << 20, || Ok(1 << 20)).unwrap();
    let before = project_limit_kib(64 << 20, 1 << 20);
    assert_eq!(add_workspace_bytes(bundle, 3 << 20).unwrap(), (64 << 20, 4 << 20));
    assert_eq!(project_limit_kib(64 << 20, 4 << 20), before + (3 << 10));
    assert_eq!(marker(bundle, "workspace-bytes"), 4 << 20);
    assert_eq!(record_project(bundle, 7, 64 << 20, || panic!("measured again")).unwrap(), 4 << 20);
    assert!(add_workspace_bytes(bundle, u64::MAX).is_err());
    assert_eq!(marker(bundle, "workspace-bytes"), 4 << 20);
}

#[test]
fn only_the_server_account_reports_uploads_or_hands_restored_files_over() {
    use abu_envctl::{TASK_UID, server_peer};
    assert!(server_peer(0).is_err());
    assert!(server_peer(TASK_UID).is_err());
    assert!(server_peer(999).is_ok());
}

#[test]
fn upload_requests_name_one_environment_and_a_byte_count() {
    for request in [
        r#"{"op":"addWorkspaceBytes","envId":"task-1"}"#,
        r#"{"op":"addWorkspaceBytes","envId":"../task","bytes":1}"#,
        r#"{"op":"addWorkspaceBytes","envId":"task-1","bytes":-1}"#,
        r#"{"op":"addWorkspaceBytes","workspace":{"kind":"upload","id":"files"},"bytes":1}"#,
        r#"{"op":"addWorkspaceBytes","envId":"task-1","bytes":1,"limit":1}"#,
    ] {
        assert!(serde_json::from_str::<Request>(request).is_err(), "{request}");
    }
    let request: Request = serde_json::from_str(r#"{"op":"addWorkspaceBytes","envId":"task-1","bytes":4096}"#).unwrap();
    assert!(matches!(request, Request::AddWorkspaceBytes { bytes: 4096, .. }));
    assert_eq!(request.env_id().map(|id| id.get().to_owned()), Some("task-1".to_owned()));
}

// Linux check W15 item 8: deleting an environment removes its bundle with everything a task left
// in it, and removes the links in it without following them.
#[test]
fn removes_a_tree_and_the_links_in_it_without_following_them() {
    use abu_envctl::remove_tree;
    let dir = fixture();
    let bundle = dir.path().join("bundle");
    fs::create_dir_all(bundle.join("upper/home/abu/nested/inner")).unwrap();
    fs::write(bundle.join("upper/home/abu/nested/inner/file"), "task").unwrap();
    fs::write(bundle.join("upper/home/abu/nested/file"), "task").unwrap();
    let outside = fixture();
    fs::create_dir(outside.path().join("kept")).unwrap();
    fs::write(outside.path().join("kept/file"), "outside").unwrap();
    symlink(outside.path().join("kept"), bundle.join("upper/home/abu/directory-link")).unwrap();
    symlink(outside.path().join("kept/file"), bundle.join("upper/home/abu/file-link")).unwrap();
    remove_tree(&bundle).unwrap();
    assert!(!bundle.exists());
    assert_eq!(fs::read_to_string(outside.path().join("kept/file")).unwrap(), "outside");
    // The tree itself is never reached through a link.
    symlink(outside.path().join("kept"), dir.path().join("linked")).unwrap();
    assert!(remove_tree(&dir.path().join("linked")).is_err());
    assert!(outside.path().join("kept/file").exists());
    assert!(remove_tree(&dir.path().join("missing")).is_err());
}

/// A filesystem mounted at the path it holds, detached when the value goes.
#[cfg(target_os = "macos")]
struct Mounted(std::path::PathBuf);

#[cfg(target_os = "macos")]
impl Drop for Mounted {
    fn drop(&mut self) {
        let detached = std::process::Command::new("/usr/bin/hdiutil").arg("detach").arg(&self.0).output().unwrap();
        assert!(detached.status.success(), "{}", String::from_utf8_lossy(&detached.stderr));
    }
}

// Linux check W15 round 8 item 6: a filesystem mounted inside an environment's tree is never
// entered, whether or not the caller unmounted it first.
#[cfg(target_os = "macos")]
#[test]
fn refuses_to_remove_a_tree_that_holds_another_filesystem() {
    use abu_envctl::remove_tree;
    use std::process::Command;
    let dir = fixture();
    let image = dir.path().join("image.dmg");
    let created = Command::new("/usr/bin/hdiutil").args(["create", "-size", "2m", "-fs", "HFS+", "-volname", "held", "-layout", "NONE"]).arg(&image).output().unwrap();
    assert!(created.status.success(), "{}", String::from_utf8_lossy(&created.stderr));
    let point = dir.path().join("bundle/upper/home/mounted");
    fs::create_dir_all(&point).unwrap();
    let attached = Command::new("/usr/bin/hdiutil").args(["attach", "-nobrowse", "-noautoopen", "-mountpoint"]).arg(&point).arg(&image).output().unwrap();
    assert!(attached.status.success(), "{}", String::from_utf8_lossy(&attached.stderr));
    let mounted = Mounted(point.clone());
    fs::write(point.join("kept"), "other filesystem").unwrap();
    assert!(remove_tree(&dir.path().join("bundle")).is_err());
    assert_eq!(fs::read_to_string(point.join("kept")).unwrap(), "other filesystem");
    drop(mounted);
}

// Linux check W15 round 8 item 6: a bind mount from the same filesystem has the same device number;
// its mount ID tells it apart. Needs root: `cargo test --test requests -- --ignored`.
#[cfg(target_os = "linux")]
#[test]
#[ignore = "needs root to bind mount"]
fn refuses_to_remove_a_tree_that_holds_a_bind_mount_from_the_same_filesystem() {
    use abu_envctl::remove_tree;
    use std::process::Command;
    let dir = fixture();
    fs::create_dir_all(dir.path().join("outside/kept")).unwrap();
    fs::write(dir.path().join("outside/kept/file"), "outside").unwrap();
    // Two levels: the mount sits below a directory the walk enters first.
    let point = dir.path().join("bundle/upper/home/abu/mounted");
    fs::create_dir_all(&point).unwrap();
    assert!(Command::new("/usr/bin/mount").arg("--bind").arg(dir.path().join("outside")).arg(&point).status().unwrap().success());
    let refused = remove_tree(&dir.path().join("bundle"));
    let kept = fs::read_to_string(dir.path().join("outside/kept/file"));
    assert!(Command::new("/usr/bin/umount").arg(&point).status().unwrap().success());
    assert!(refused.is_err());
    assert_eq!(kept.unwrap(), "outside");
}
