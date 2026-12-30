use envd::files::{FileRoot, MAX_READ};
use std::{fs, os::unix::fs::symlink, path::Path};

#[test]
fn writes_preserve_executable_permissions_and_create_readable_files() {
    use std::os::unix::fs::PermissionsExt;
    const MASK: &str = "ABU_TEST_CHILD_UMASK";
    let Some(mask) = std::env::var_os(MASK) else {
        for mask in ["0022", "0077"] {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "writes_preserve_executable_permissions_and_create_readable_files"])
                .env(MASK, mask).status().unwrap();
            assert!(status.success(), "umask {mask}");
        }
        return;
    };
    let (mask, expected) = match mask.to_str().unwrap() {
        "0022" => (0o022, 0o644),
        "0077" => (0o077, 0o600),
        value => panic!("Unexpected fixture umask {value}"),
    };
    unsafe { libc::umask(mask); }
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let root = FileRoot::open(fixture.path()).unwrap();
    let path = fixture.path().join("program");
    root.write("program", b"first").unwrap();
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, expected);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    root.write("program", b"second").unwrap();
    assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o755);
}

#[test]
fn workspace_operations_use_checked_handles() {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let workspace = fixture.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    let root = FileRoot::open(&workspace).unwrap();
    root.write("note", b"abc").unwrap();
    assert_eq!(root.read("note").unwrap(), b"abc");
    let opened = root.open_read("note").unwrap();
    fs::rename(workspace.join("note"), workspace.join("previous")).unwrap();
    fs::write(workspace.join("note"), b"abc").unwrap();
    assert!(opened.read().is_err());
    root.remove("previous").unwrap();
    assert_eq!(root.digest("note").unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert_eq!(root.list(".").unwrap()[0].name, "note");
    root.rename("note", "renamed").unwrap();
    root.remove("renamed").unwrap();
    assert!(root.list(".").unwrap().is_empty());

    let outside = fixture.path().join("outside");
    fs::write(&outside, b"private").unwrap();
    symlink(fixture.path(), workspace.join("link")).unwrap();
    fs::hard_link(&outside, workspace.join("alias")).unwrap();
    root.write("regular", b"original").unwrap();
    for path in ["../outside", "/outside", "link/outside", "alias"] {
        assert!(root.read(path).is_err(), "{path}");
        assert!(root.write(path, b"new").is_err(), "{path}");
        assert!(root.digest(path).is_err(), "{path}");
        assert!(root.rename(path, "result").is_err(), "{path}");
        assert!(root.rename("regular", path).is_err(), "{path}");
        assert!(root.remove(path).is_err(), "{path}");
    }
    assert_eq!(fs::read(outside).unwrap(), b"private");
    assert_eq!(root.read("regular").unwrap(), b"original");
    let oversized = fs::File::create(workspace.join("large")).unwrap();
    oversized.set_len(MAX_READ + 1).unwrap();
    assert!(root.read("large").is_err());
    assert!(root.digest("large").is_err());
}

#[test]
fn new_names_appear_complete_and_moves_keep_existing_entries() {
    use std::os::unix::fs::MetadataExt;
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let root = FileRoot::open(fixture.path()).unwrap();
    let names = || root.list(".").unwrap().into_iter().map(|entry| entry.name).collect::<Vec<_>>();

    root.write("created", b"first").unwrap();
    assert_eq!(names(), ["created"]);
    assert_eq!(fs::metadata(fixture.path().join("created")).unwrap().nlink(), 1);
    root.rename("created", "moved").unwrap();
    assert_eq!(names(), ["moved"]);
    assert_eq!(root.read("moved").unwrap(), b"first");

    root.mkdir("folder/child").unwrap();
    root.write("folder/child/note", b"nested").unwrap();
    root.rename("folder", "renamed").unwrap();
    assert_eq!(root.read("renamed/child/note").unwrap(), b"nested");
    root.rename("moved", "renamed/child/moved").unwrap();
    assert_eq!(root.read("renamed/child/moved").unwrap(), b"first");
    assert_eq!(names(), ["renamed"]);

    // A directory keeps its content when another directory is moved to its name.
    root.mkdir("other").unwrap();
    assert!(root.rename("other", "renamed").is_err());
    assert_eq!(root.read("renamed/child/note").unwrap(), b"nested");
    assert_eq!(names(), ["other", "renamed"]);
}

#[test]
fn replacing_root_path_cannot_redirect_an_open_root() {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&scratch).unwrap();
    let fixture = tempfile::tempdir_in(scratch).unwrap();
    let path = fixture.path().join("workspace");
    fs::create_dir(&path).unwrap();
    let root = FileRoot::open(&path).unwrap();
    fs::rename(&path, fixture.path().join("moved")).unwrap();
    fs::create_dir(&path).unwrap();
    fs::write(path.join("note"), b"replacement").unwrap();
    assert!(root.read("note").is_err());
}
