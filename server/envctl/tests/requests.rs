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
        r#"{"op":"create","envId":"ok","imageVersion":"../v","workspace":{"kind":"empty","id":"ok"}}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","workspace":{"kind":"upload","id":"../w"}}"#,
        r#"{"op":"create","envId":"ok","imageVersion":"v1","workspace":{"kind":"other","id":"ok"}}"#,
    ] {
        assert!(serde_json::from_str::<Request>(json).is_err(), "{json}");
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"pause","envId":"a-123"}"#).is_ok());
    for op in ["start", "exec", "resume", "stop", "delete"] {
        assert!(serde_json::from_value::<Request>(serde_json::json!({"op":op,"envId":"task-1"})).is_ok());
    }
    assert!(serde_json::from_str::<Request>(r#"{"op":"create","envId":"task-1","imageVersion":"v1","workspace":{"kind":"upload","id":"files"}}"#).is_ok());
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
