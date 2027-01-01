use regex::Regex;
use serde_yaml_ng::Value;

fn compose() -> Value {
    serde_yaml_ng::from_str(include_str!("../../compose.yaml")).unwrap()
}

#[test]
fn all_base_images_have_index_digests() {
    let compose = compose();
    let services = &compose["services"];
    let pinned = Regex::new(r"^FROM \S+:\S+@sha256:[a-f0-9]{64}(?:\s|$)").unwrap();
    for build in [
        include_str!("../Dockerfile"),
        services["iroh-relay"]["build"]["dockerfile_inline"].as_str().unwrap(),
        services["iroh-dns-server"]["build"]["dockerfile_inline"].as_str().unwrap(),
    ] {
        let bases: Vec<_> = build.lines().filter(|line| line.starts_with("FROM ")).collect();
        assert_eq!(bases.len(), 2);
        for base in bases {
            assert!(pinned.is_match(base), "{base}");
        }
    }
}

#[test]
fn services_disable_new_privileges() {
    let compose = compose();
    for name in ["abu-gate", "iroh-relay", "iroh-dns-server"] {
        let options = compose["services"][name]["security_opt"].as_sequence().unwrap();
        assert!(options.iter().any(|v| v.as_str() == Some("no-new-privileges:true")), "{name}");
    }
}

#[test]
fn prerequisites_include_dig() {
    let introduction = include_str!("../../README.md").split_once("\n## ").unwrap().0;
    assert!(introduction.contains("`dig`"));
}

#[test]
fn relay_changes_run_locked_rust_checks() {
    let workflow: Value = serde_yaml_ng::from_str(include_str!("../../../.github/workflows/abu-gate.yml")).unwrap();
    let events = workflow["on"].as_mapping().unwrap();
    assert_eq!(events.len(), 2);
    for event in ["push", "pull_request"] {
        let paths = workflow["on"][event]["paths"].as_sequence().unwrap();
        assert_eq!(paths.as_slice(), &[Value::String("relay/**".into())]);
    }
    let job = &workflow["jobs"]["check"];
    assert_eq!(job["defaults"]["run"]["working-directory"].as_str(), Some("relay/abu-gate"));
    let commands: Vec<_> = job["steps"].as_sequence().unwrap().iter()
        .filter_map(|step| step["run"].as_str()).collect();
    for command in [
        "rustup toolchain install 1.97.1 --component clippy",
        "rustup default 1.97.1",
        "cargo test --locked -- --include-ignored",
        "cargo clippy --locked --all-targets -- -D warnings",
    ] {
        assert!(commands.contains(&command), "{command}");
    }
}
