use abu_envctl::{Id, ImageKind, memory_limit, oci_config};

#[test]
fn bundle_limits_mounts_and_service_cgroup_are_independent_of_the_daemon() {
    let id: Id = serde_json::from_str("\"task-7\"").unwrap();
    let config = oci_config(&id, "/held/workspace", "/held/skills", "/images/v1/envd", ImageKind::Task, 3 << 30).unwrap();
    // The agent every start runs is the installed file, whatever the task left at that path.
    assert_eq!(config["process"]["args"], serde_json::json!(["/usr/local/bin/envd"]));
    let agent = config["mounts"].as_array().unwrap().iter().find(|m| m["destination"] == "/usr/local/bin/envd").unwrap();
    assert_eq!(agent["source"], "/images/v1/envd");
    assert_eq!(agent["options"], serde_json::json!(["bind", "ro", "nosuid", "nodev"]));
    assert_eq!(config["linux"]["resources"]["memory"]["limit"], 2_u64 << 30);
    assert_eq!(config["linux"]["resources"]["cpu"]["quota"], 200_000);
    assert_eq!(memory_limit(9 << 30).unwrap(), 4_u64 << 30);
    assert!(memory_limit(1 << 30).is_err());
    assert_eq!(config["linux"]["resources"]["pids"]["limit"], 1024);
    assert_eq!(config["linux"]["cgroupsPath"], "/system.slice/abu-envctl.service/task-7");
    assert_eq!(config["process"]["user"]["uid"], 1000);
    let skills = config["mounts"].as_array().unwrap().iter().find(|m| m["destination"] == "/opt/abu-skills").unwrap();
    assert!(skills["options"].as_array().unwrap().contains(&"ro".into()));

    let connector_id: Id = serde_json::from_str("\"connector-1\"").unwrap();
    let connector = oci_config(&connector_id, "/held/workspace", "/held/skills", "/images/v1/envd", ImageKind::Connector, 8 << 30).unwrap();
    assert_eq!(connector["linux"]["resources"]["memory"]["limit"], 1_u64 << 30);
    assert_eq!(connector["linux"]["resources"]["memory"]["swap"], 1_u64 << 30);
    assert_eq!(connector["linux"]["resources"]["cpu"]["quota"], 100_000);

    let service = include_str!("../abu-envctl.service");
    for directive in ["User=root", "Group=abu", "Delegate=yes", "ExecStart=/opt/abu/bin/abu-envctl"] {
        assert!(service.lines().any(|line| line == directive));
    }
}
