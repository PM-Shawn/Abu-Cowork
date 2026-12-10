use abu_envctl::{Id, memory_limit, oci_config};

#[test]
fn bundle_limits_mounts_and_service_cgroup_are_independent_of_the_daemon() {
    let id: Id = serde_json::from_str("\"task-7\"").unwrap();
    let config = oci_config(&id, "/held/workspace", "/held/skills", 3 << 30).unwrap();
    assert_eq!(config["linux"]["resources"]["memory"]["limit"], 2_u64 << 30);
    assert_eq!(memory_limit(9 << 30).unwrap(), 4_u64 << 30);
    assert!(memory_limit(1 << 30).is_err());
    assert_eq!(config["linux"]["resources"]["pids"]["limit"], 1024);
    assert_eq!(config["linux"]["cgroupsPath"], "/system.slice/abu-envctl.service/task-7");
    assert_eq!(config["process"]["user"]["uid"], 0);
    assert_eq!(config["process"]["cwd"], "/");
    assert_eq!(config["process"]["noNewPrivileges"], true);
    for set in ["effective", "permitted", "bounding"] {
        assert_eq!(config["process"]["capabilities"][set], serde_json::json!(["CAP_SETUID", "CAP_SETGID", "CAP_KILL"]));
    }
    let skills = config["mounts"].as_array().unwrap().iter().find(|m| m["destination"] == "/opt/abu-skills").unwrap();
    assert!(skills["options"].as_array().unwrap().contains(&"ro".into()));
    let service = include_str!("../abu-envctl.service");
    for directive in ["User=root", "Group=abu", "Delegate=yes", "ExecStart=/opt/abu/bin/abu-envctl"] {
        assert!(service.lines().any(|line| line == directive));
    }
}
