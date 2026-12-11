use abu_envctl::{Request, checked_directory, group_allowed};
use std::{fs, os::unix::fs::symlink, path::Path};

#[test]
fn validates_all_identifiers_and_refuses_extra_arguments() {
    for id in ["../x", "a/b", "x\\y", ".", "..", "", "-h", "abc\n", "café"] {
        let request = serde_json::json!({"op":"pause","envId":id});
        assert!(serde_json::from_value::<Request>(request).is_err(), "{id}");
    }
    for json in [
        r#"{"op":"pause","envId":"safe","path":"/etc"}"#,
        r#"{"op":"exec","envId":"safe","cmd":"sh"}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"../v","workspace":{"kind":"empty","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","workspace":{"kind":"upload","id":"../w"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","workspace":{"kind":"other","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
    ] {
        assert!(serde_json::from_str::<Request>(json).is_err(), "{json}");
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"pause","envId":"a-123"}"#).is_ok());
    for op in ["start", "exec", "resume", "stop", "delete"] {
        assert!(serde_json::from_value::<Request>(serde_json::json!({"op":op,"envId":"task-1"})).is_ok());
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"create","envId":"task-1","imageVersion":"v1","workspace":{"kind":"upload","id":"files"},"memoryBytes":4294967296,"upperBytes":67108864}"#).is_ok());
}

#[test]
fn validates_creation_limits_against_host_memory_before_creation() {
    use abu_envctl::validate_limits;
    for upper in [64 << 20, 20 << 30] { validate_limits(3 << 30, 2 << 30, upper).unwrap(); }
    for upper in [0, (64 << 20) - 1, (20 << 30) + 1] {
        assert!(validate_limits(3 << 30, 2 << 30, upper).is_err());
    }
    assert!(validate_limits(3 << 30, 4 << 30, 64 << 20).is_err());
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
    for _ in 0..200 { allocated_bytes(open(&root)).unwrap(); }
    done.store(true, Ordering::Relaxed);
    churn.join().unwrap();
}

// Review F2: a package manager swaps package directories for links to a local package while the
// folder is measured. Every measurement succeeds.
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
    for _ in 0..2000 { allocated_bytes(open(&root)).unwrap(); }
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
    use std::io;
    let dir = fixture();
    fs::create_dir(dir.path().join("folder")).unwrap();
    fs::write(dir.path().join("folder/file"), "x").unwrap();
    // A task folder that is gone, a broken binding.json or a failed quotactl: no retry finds it again.
    let missing = checked_directory(dir.path(), "gone").unwrap_err();
    assert!(!retryable(&missing));
    assert!(!retryable(&io::Error::from_raw_os_error(libc::ENOENT)));
    assert!(!retryable(&io::Error::from_raw_os_error(libc::ENOTDIR)));
    let changed = walk_tree(open(dir.path()), |_, _| Err(io::Error::from_raw_os_error(libc::ENOENT))).unwrap_err();
    assert!(retryable(&changed), "{changed}");
    let failed = walk_tree(open(dir.path()), |_, _| Err(io::Error::from_raw_os_error(libc::EIO))).unwrap_err();
    assert!(!retryable(&failed), "{failed}");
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
    walk_tree(open(root), |entry, stat| {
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
    }).unwrap();
    assert!(swapped);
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
    for _ in 0..2000 { grant_access(open(&root), me, abu).unwrap(); }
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
fn reads_one_bounded_json_request_and_preserves_trailing_frames() {
    use std::io::{Cursor, Read};
    use abu_envctl::read_request;
    let json = br#"{"op":"exec","envId":"task"}"#;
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
