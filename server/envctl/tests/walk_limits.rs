// Review F2: a walk keeps a fixed number of descriptors open, whatever the width and depth of the
// tree. This file holds one test, because the descriptor limit applies to the whole test process.
use abu_envctl::{adopt_restored, allocated_bytes, grant_access};
use rustix::fs::{AtFlags, Mode, OFlags, mkdirat, openat, renameat, statat, unlinkat};
use std::{fs, os::{fd::OwnedFd, unix::fs::{MetadataExt, PermissionsExt}}, path::Path};

const WIDE: usize = 3000;
const DEEP: usize = 5000;

fn directory(parent: &OwnedFd, name: &str) -> OwnedFd {
    openat(parent, name, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty()).unwrap()
}

/// The deepest directory of the chain, reached one level at a time.
fn deepest(root: &Path) -> OwnedFd {
    let mut current = directory(&OwnedFd::from(fs::File::open(root).unwrap()), "deep");
    for _ in 1..DEEP { current = directory(&current, "d"); }
    current
}

/// Removes the chain without holding a descriptor per level: each level moves up to the top before it goes.
fn remove_chain(root: &Path) {
    let top = OwnedFd::from(fs::File::open(root).unwrap());
    loop {
        let level = directory(&top, "deep");
        unlinkat(&level, "file", AtFlags::empty()).ok();
        let nested = renameat(&level, "d", &top, "next").is_ok();
        drop(level);
        unlinkat(&top, "deep", AtFlags::REMOVEDIR).unwrap();
        if !nested { break; }
        renameat(&top, "next", &top, "deep").unwrap();
    }
}

fn other_group(path: &Path) -> u32 {
    let current = fs::metadata(path).unwrap().gid();
    // Root may give an entry any group.
    if unsafe { libc::geteuid() } == 0 { return current.wrapping_add(4242); }
    let mut groups = vec![0 as libc::gid_t; 64];
    let count = unsafe { libc::getgroups(groups.len() as libc::c_int, groups.as_mut_ptr()) };
    assert!(count > 0);
    groups.truncate(count as usize);
    groups.into_iter().find(|gid| *gid != current).expect("a second group of this account")
}

#[test]
fn walks_wide_and_deep_trees_under_a_limit_of_256_open_descriptors() {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
    fs::create_dir_all(&scratch).unwrap();
    let dir = tempfile::tempdir_in(scratch).unwrap();
    let root = dir.path();
    fs::create_dir(root.join("wide")).unwrap();
    for file in 0..WIDE { fs::write(root.join(format!("wide/{file}")), "x").unwrap(); }
    {
        let mut current = OwnedFd::from(fs::File::open(root).unwrap());
        mkdirat(&current, "deep", Mode::from_raw_mode(0o700)).unwrap();
        current = directory(&current, "deep");
        for _ in 1..DEEP {
            mkdirat(&current, "d", Mode::from_raw_mode(0o700)).unwrap();
            current = directory(&current, "d");
        }
        drop(openat(&current, "file", OFlags::CREATE | OFlags::WRONLY | OFlags::CLOEXEC, Mode::from_raw_mode(0o600)).unwrap());
    }
    let me = fs::metadata(root).unwrap().uid();
    let abu = other_group(root);

    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) }, 0);
    let original = limit.rlim_cur;
    limit.rlim_cur = 256;
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);
    let results = (
        allocated_bytes(fs::File::open(root).unwrap()),
        grant_access(fs::File::open(root).unwrap(), me, abu),
        adopt_restored(fs::File::open(root).unwrap(), me, me, abu),
    );
    limit.rlim_cur = original;
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);

    let bytes = results.0.unwrap();
    assert!(bytes >= (WIDE as u64) * 512, "{bytes}");
    results.1.unwrap();
    results.2.unwrap();
    // The walks reached the last file of the wide folder and the file at the bottom of the chain.
    let wide = fs::symlink_metadata(root.join(format!("wide/{}", WIDE - 1))).unwrap();
    assert_eq!((wide.permissions().mode() & 0o060, wide.gid()), (0o060, abu));
    let bottom = statat(deepest(root), "file", AtFlags::SYMLINK_NOFOLLOW).unwrap();
    assert_eq!((bottom.st_mode & 0o060, bottom.st_gid), (0o060, abu));
    remove_chain(root);
}
