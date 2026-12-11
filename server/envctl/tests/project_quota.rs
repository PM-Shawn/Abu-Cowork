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

// Review F2: the project is assigned under a limit of 256 descriptors to a folder of 3000 files and
// a chain of 5000 directories.
#[test]
#[ignore = "needs root and a filesystem mounted with project quotas"]
fn assigns_the_project_to_wide_and_deep_trees_under_a_limit_of_256_open_descriptors() {
    use rustix::fs::{AtFlags, Mode, OFlags, mkdirat, openat, statat};
    use std::os::fd::OwnedFd;
    let base = PathBuf::from(std::env::var("ABU_TEST_PRJQUOTA_DIR").unwrap());
    let device = PathBuf::from(std::env::var("ABU_TEST_PRJQUOTA_DEVICE").unwrap());
    let folder = tempfile::tempdir_in(&base).unwrap();
    fs::create_dir(folder.path().join("wide")).unwrap();
    for file in 0..3000 { fs::write(folder.path().join(format!("wide/{file}")), vec![1u8; 4096]).unwrap(); }
    let open = |parent: &OwnedFd, name: &str| openat(parent, name, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty()).unwrap();
    let mut current = OwnedFd::from(fs::File::open(folder.path()).unwrap());
    for level in 0..5000 {
        let name = if level == 0 { "deep" } else { "d" };
        mkdirat(&current, name, Mode::from_raw_mode(0o700)).unwrap();
        current = open(&current, name);
    }
    drop(current);
    let project = 0x4000_0000 + std::process::id() + 1;
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) }, 0);
    let original = limit.rlim_cur;
    limit.rlim_cur = 256;
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);
    let assigned = assign_project(fs::File::open(folder.path()).unwrap(), project);
    limit.rlim_cur = original;
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);
    assigned.unwrap();
    assert!(project_space(&device, project).unwrap() >= 3000 * 4096);
    // Removes the chain one level at a time: each level moves up to the top before it goes.
    let top = OwnedFd::from(fs::File::open(folder.path()).unwrap());
    loop {
        let nested = rustix::fs::renameat(open(&top, "deep"), "d", &top, "next").is_ok();
        rustix::fs::unlinkat(&top, "deep", AtFlags::REMOVEDIR).unwrap();
        if !nested { break; }
        rustix::fs::renameat(&top, "next", &top, "deep").unwrap();
    }
    assert!(statat(&top, "deep", AtFlags::SYMLINK_NOFOLLOW).is_err());
}
