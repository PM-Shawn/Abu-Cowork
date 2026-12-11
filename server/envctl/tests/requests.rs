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
