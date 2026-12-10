use envd::{agent::{Agent, command_environment}, frames::Frame};
use std::{collections::BTreeMap, io::Cursor, path::Path, sync::{Arc, Mutex}};

#[test]
fn mkdir_uses_the_root_and_skills_are_read_only() {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    std::fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let output = Arc::new(Mutex::new(Vec::new()));
    let mut agent = Agent::with_skills(fixture.path(), fixture.path(), fixture.path(), output).unwrap();
    agent.control(1, br#"{"op":"mkdir","root":"workspace","path":"a/b"}"#).unwrap();
    assert!(fixture.path().join("a/b").is_dir());
    assert!(agent.control(2, br#"{"op":"mkdir","root":"skills","path":"c"}"#).is_err());
    assert!(agent.control(3, br#"{"op":"write","root":"skills","path":"new"}"#).is_err());
    assert!(agent.control(4, br#"{"op":"list","root":"skills","path":"a"}"#).is_ok());
}

#[test]
fn file_and_command_channels_use_real_files_and_processes() {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    std::fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let output = Arc::new(Mutex::new(Vec::new()));
    let mut agent = Agent::with_skills(fixture.path(), fixture.path(), fixture.path(), output.clone()).unwrap();
    agent.control(1, br#"{"op":"write","root":"workspace","path":"doc"}"#).unwrap();
    agent.receive(Frame { channel: 4, id: 1, bytes: b"hello".to_vec() }).unwrap();
    agent.control(2, br#"{"op":"read","root":"workspace","path":"doc"}"#).unwrap();
    agent.control(3, br#"{"op":"exec","cmd":["/bin/echo","ok"],"cwd":"/","env":{}}"#).unwrap();
    agent.join_commands();
    let bytes = output.lock().unwrap();
    let mut input = Cursor::new(&*bytes);
    let mut frames = vec![];
    while let Some(frame) = Frame::read(&mut input).unwrap() { frames.push(frame); }
    assert!(frames.iter().any(|f| f.id == 2 && f.channel == 4 && f.bytes == b"hello"));
    assert!(frames.iter().any(|f| f.id == 3 && f.channel == 1 && f.bytes == b"ok\n"));
    assert!(frames.iter().any(|f| f.id == 3 && f.channel == 0 && serde_json::from_slice::<serde_json::Value>(&f.bytes).unwrap()["exit"] == 0));
}

#[test]
fn command_environment_sets_all_proxy_variables() {
    let env = command_environment(BTreeMap::from([("http_proxy".into(), "wrong".into())]));
    for key in ["http_proxy", "https_proxy", "all_proxy", "no_proxy"] {
        assert_eq!(env[key], env[&key.to_ascii_uppercase()]);
    }
    assert_eq!(env["http_proxy"], "http://127.0.0.1:3128");
    assert_eq!(env["NODE_USE_ENV_PROXY"], "1");
}

#[test]
fn standard_input_and_termination_address_the_requested_process() {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    std::fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let output = Arc::new(Mutex::new(Vec::new()));
    let mut agent = Agent::with_skills(fixture.path(), fixture.path(), fixture.path(), output.clone()).unwrap();
    let start = br#"{"op":"exec","cmd":["/bin/cat"],"cwd":"/","stdin":true,"env":{}}"#;
    agent.control(7, start).unwrap();
    assert!(agent.control(7, start).is_err());
    agent.control(8, start).unwrap();
    agent.receive(Frame { channel: 3, id: 7, bytes: b"bytes".to_vec() }).unwrap();
    agent.control(7, br#"{"op":"closeStdin"}"#).unwrap();
    agent.control(8, br#"{"op":"terminate"}"#).unwrap();
    agent.join_commands();
    let buffer = output.lock().unwrap();
    let mut input = Cursor::new(&*buffer);
    let mut events = vec![];
    while let Some(frame) = Frame::read(&mut input).unwrap() { events.push(frame); }
    assert!(events.iter().any(|f| f.id == 7 && f.channel == 1 && f.bytes == b"bytes"));
    assert!(events.iter().any(|f| f.id == 8 && f.channel == 0 && serde_json::from_slice::<serde_json::Value>(&f.bytes).unwrap()["exit"] == 137));
}
