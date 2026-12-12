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
        r#"{"op":"create","envId":"ok","imageVersion":"../v","imageKind":"task","workspace":{"kind":"empty","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","imageKind":"task","workspace":{"kind":"upload","id":"../w"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","imageKind":"task","workspace":{"kind":"other","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","workspace":{"kind":"empty","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","imageKind":"../task","workspace":{"kind":"empty","id":"ok"},"memoryBytes":4294967296,"upperBytes":67108864}"#,
    ] {
        assert!(serde_json::from_str::<Request>(json).is_err(), "{json}");
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"pause","envId":"a-123"}"#).is_ok());
    for op in ["start", "exec", "resume", "stop", "delete"] {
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
fn reports_cgroup_usage_and_limits_from_the_environment_directory() {
    use abu_envctl::cgroup_state;
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let cgroup = fixture.path();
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
