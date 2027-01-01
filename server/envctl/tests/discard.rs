use abu_envctl::{remove_tree, set_aside};
use std::{fs, path::{Path, PathBuf}};

fn scratch() -> tempfile::TempDir {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&base).unwrap();
    tempfile::tempdir_in(base.canonicalize().unwrap()).unwrap()
}

// A tree a task can prepare: nested further than the process may hold directories open, beside many files.
fn task_tree(root: &Path, depth: usize, files: usize) {
    fs::create_dir(root).unwrap();
    for index in 0..files { fs::write(root.join(format!("f{index}")), b"").unwrap(); }
    let mut path = root.to_owned();
    for _ in 0..depth { path.push("d"); }
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("leaf"), b"deep").unwrap();
    std::os::unix::fs::symlink("/", root.join("d/link")).unwrap();
}

#[test]
fn a_prepared_tree_moves_aside_whole_and_is_deleted_within_the_descriptor_limit() {
    let fixture = scratch();
    let (depth, files, limit) = (300, 2000, 64);
    let tree = fixture.path().join("bundle");
    task_tree(&tree, depth, files);
    let removed = fixture.path().join("removed");
    fs::create_dir(&removed).unwrap();

    let aside = set_aside(&tree, &removed, "task-1.").unwrap();
    assert!(!tree.try_exists().unwrap());
    assert_eq!(aside.parent().unwrap(), removed);
    assert!(aside.file_name().unwrap().to_str().unwrap().starts_with("task-1."));
    // Nothing below the moved entry was visited.
    assert_eq!(fs::read_dir(&aside).unwrap().count(), files + 1);
    let mut leaf: PathBuf = aside.clone();
    for _ in 0..depth { leaf.push("d"); }
    assert_eq!(fs::read(leaf.join("leaf")).unwrap(), b"deep");

    // A second entry of the same name takes another spare name.
    fs::create_dir(&tree).unwrap();
    let second = set_aside(&tree, &removed, "task-1.").unwrap();
    assert_ne!(second, aside);
    assert_eq!(fs::read_dir(&removed).unwrap().count(), 2);

    let mut saved = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut saved) }, 0);
    let lowered = libc::rlimit { rlim_cur: limit, rlim_max: saved.rlim_max };
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &lowered) }, 0);
    let deleted = remove_tree(&aside);
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &saved) }, 0);
    deleted.unwrap();
    assert!(!aside.try_exists().unwrap());
    remove_tree(&second).unwrap();
    assert_eq!(fs::read_dir(&removed).unwrap().count(), 0);
    // The link inside the tree was removed as a name: its target keeps its entries.
    assert!(Path::new("/").read_dir().unwrap().next().is_some());
}
