use std::process::Command;

#[test]
fn refuses_arguments_other_than_own_root_alone() {
    for args in [&["own-root", "/"][..], &["own-root", "--uid=0"], &["unknown"]] {
        let output = Command::new(env!("CARGO_BIN_EXE_envd")).args(args).output().unwrap();
        assert!(!output.status.success(), "{args:?}");
        assert!(String::from_utf8_lossy(&output.stderr).contains("Unexpected arguments"), "{args:?}");
    }
}
