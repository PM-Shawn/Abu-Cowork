#![cfg(target_os = "linux")]
// Needs root and a filesystem mounted with project quotas: ABU_TEST_PRJQUOTA_DIR names a directory
// on it and ABU_TEST_PRJQUOTA_DEVICE its device. Run with `cargo test -- --ignored`.
use abu_envctl::{assign_project, project_space};
use std::{fs, io::Write, path::PathBuf};

// Review F3: a task writes a file in its task folder, keeps it open and deletes it.
#[test]
#[ignore = "needs root and a filesystem mounted with project quotas"]
fn counts_task_folder_files_deleted_while_open_in_the_environment_project() {
    let base = PathBuf::from(std::env::var("ABU_TEST_PRJQUOTA_DIR").unwrap());
    let device = PathBuf::from(std::env::var("ABU_TEST_PRJQUOTA_DEVICE").unwrap());
    let folder = tempfile::tempdir_in(&base).unwrap();
    fs::create_dir(folder.path().join("uploaded")).unwrap();
    fs::write(folder.path().join("uploaded/report"), vec![1u8; 8 << 20]).unwrap();
    let project = 0x4000_0000 + std::process::id();
    assign_project(fs::File::open(folder.path()).unwrap(), project).unwrap();
    let uploaded = project_space(&device, project).unwrap();
    assert!(uploaded >= 8 << 20, "{uploaded}");
    let mut held = fs::File::create(folder.path().join("held")).unwrap();
    held.write_all(&vec![1u8; 64 << 20]).unwrap();
    held.sync_all().unwrap();
    fs::remove_file(folder.path().join("held")).unwrap();
    held.write_all(&vec![1u8; 64 << 20]).unwrap();
    held.sync_all().unwrap();
    let counted = project_space(&device, project).unwrap();
    assert!(counted >= uploaded + (128 << 20), "{counted}");
    // A walk of the folder cannot see the deleted file.
    assert!(abu_envctl::allocated_bytes(fs::File::open(folder.path()).unwrap()).unwrap() < 16 << 20);
}
