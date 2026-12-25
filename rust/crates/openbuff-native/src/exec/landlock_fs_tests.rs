//! Real per-thread Landlock canaries; the test harness remains unrestricted.
use super::*;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

struct Fixture {
    root: PathBuf,
    plan: super::super::control::NativePlan,
}
impl Fixture {
    fn new(refer: bool) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "ob-refer-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        for name in ["scratch", "input", "runtime", "cache", "sibling"] {
            fs::create_dir(root.join(name)).unwrap();
        }
        fs::create_dir(root.join("scratch/child")).unwrap();
        fs::write(
            root.join("runtime/file"),
            "host-selected regular runtime file",
        )
        .unwrap();
        let mounts = ["scratch", "input", "runtime", "runtime/file", "cache", "sibling"].map(|name| {
            let p = root.join(name);
            let stat = fs::metadata(&p).unwrap();
            serde_json::json!({"source":p,"destination":p,"write":name=="scratch","dev":stat.dev().to_string(),"ino":stat.ino().to_string()})
        });
        let mut value = serde_json::json!({
            "schema":"openbuff.exec.plan.v1", "protocol":super::super::control::PROTOCOL,
            "launchId":"launch", "resourceId":"resource", "resourceGeneration":"generation",
            "ownerId":"owner", "requestId":"request", "leaseId":"lease", "correlation":{},
            "executionBindingDigest":"a".repeat(64),
            "artifact":{"sha256":"a".repeat(64), "platform":"linux-x64-gnu", "crateVersion":env!("CARGO_PKG_VERSION"), "workspaceProtocol":"1"},
            "executable":"/usr/bin/true", "sealedExecutableSha256":"b".repeat(64), "argv":[], "cwd":root.join("input"), "env":[],
            "policy":"workspace-write", "required":[], "optional":[], "mode":"linux-bwrap-seccomp",
            "bwrap":{"path":"/usr/bin/bwrap", "sha256":"a".repeat(64)}, "mounts":mounts, "symlinks":[],
            "network":"deny", "landlock":"optional", "expiryNs":null, "deadlines":{}, "filterDigest":"a".repeat(64),
            "cleanupLimits":{"termGraceMs":200,"killReapGraceMs":200,"joinGraceMs":1000,"reportGraceMs":200},
            "outputLimits":{"authority":"host-spool","maxRetainedBytes":1024,"controlFrameBytes":65536,"prepareFrameBytes":1048576}
        });
        if refer {
            value["scratchRefer"] = serde_json::json!(root.join("scratch"));
        }
        let plan = serde_json::from_value(value).unwrap();
        Self { root, plan }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}

fn unchanged_refusal(source: &Path, destination: &Path, link: bool) {
    let before = fs::read(source).unwrap();
    assert!(!destination.exists());
    let result = if link {
        fs::hard_link(source, destination)
    } else {
        fs::rename(source, destination)
    };
    let error = result.expect_err("REFER unexpectedly crossed the selected scratch boundary");
    assert!(
        [
            Some(libc::EXDEV),
            Some(libc::EACCES),
            Some(libc::EPERM),
            Some(libc::EROFS)
        ]
        .contains(&error.raw_os_error()),
        "{error}"
    );
    assert_eq!(fs::read(source).unwrap(), before);
    assert!(!destination.exists());
}

#[test]
fn explicit_refer_allows_only_intra_scratch_publication_and_keeps_legacy_denial() {
    for refer in [false, true] {
        let f = Fixture::new(refer);
        f.plan.validate(None).unwrap();
        let root = f.root.clone();
        let plan = f.plan.clone();
        // Files are prepared before confinement; no host endpoint or real checkout
        // is modified. Only the disposable worker inherits this Landlock domain.
        for name in [
            "scratch/source",
            "scratch/child/up",
            "input/source",
            "runtime/source",
            "cache/source",
            "sibling/source",
            "outside",
        ] {
            fs::write(root.join(name), name).unwrap();
        }
        std::thread::spawn(move || {
            let report = apply_native_ruleset(&plan)
                .expect("selected Landlock capability must be supported, never silently skipped");
            assert_eq!(report.status, "fully-enforced");
            assert_eq!(report.abi, if refer { 2 } else { 1 });
            assert_eq!(
                report.refer_paths,
                if refer {
                    vec![root.join("scratch").to_str().unwrap().to_owned()]
                } else {
                    vec![]
                }
            );
            assert!(report.write_paths.contains(&"/tmp".to_owned()));
            assert!(report.write_paths.contains(&"/dev".to_owned()));
            assert_eq!(
                fs::read_to_string(root.join("runtime/file")).unwrap(),
                "host-selected regular runtime file"
            );
            fs::rename(root.join("scratch/source"), root.join("scratch/same-dir")).unwrap();
            if refer {
                fs::rename(
                    root.join("scratch/same-dir"),
                    root.join("scratch/child/down"),
                )
                .unwrap();
                fs::rename(root.join("scratch/child/up"), root.join("scratch/up")).unwrap();
                fs::hard_link(root.join("scratch/up"), root.join("scratch/child/link")).unwrap();
                assert_eq!(
                    fs::metadata(root.join("scratch/up")).unwrap().ino(),
                    fs::metadata(root.join("scratch/child/link")).unwrap().ino()
                );
            } else {
                unchanged_refusal(
                    &root.join("scratch/same-dir"),
                    &root.join("scratch/child/down"),
                    false,
                );
                unchanged_refusal(
                    &root.join("scratch/same-dir"),
                    &root.join("scratch/child/link"),
                    true,
                );
            }
            let source = root.join(if refer {
                "scratch/up"
            } else {
                "scratch/same-dir"
            });
            for boundary in ["input", "runtime", "cache", "sibling", ""] {
                let external = root.join(boundary);
                for link in [false, true] {
                    unchanged_refusal(
                        &source,
                        &external.join(if link {
                            "from-scratch-link"
                        } else {
                            "from-scratch"
                        }),
                        link,
                    );
                    let outside_source = if boundary.is_empty() {
                        root.join("outside")
                    } else {
                        external.join("source")
                    };
                    unchanged_refusal(
                        &outside_source,
                        &root.join("scratch").join(if link {
                            "from-outside-link"
                        } else {
                            "from-outside"
                        }),
                        link,
                    );
                }
            }
            // /tmp's existing V1 writable grant must not acquire REFER just
            // because one nested scratch has requested it.
            unchanged_refusal(
                &root.join("input/source"),
                &root.join("sibling/from-input"),
                false,
            );
        })
        .join()
        .unwrap();
    }
}

#[test]
fn scratch_report_refuses_missing_partial_wrong_or_extra_grants() {
    let good =
        serde_json::json!({"abi":2,"status":"fully-enforced","referPaths":["/owned/scratch"]});
    assert!(scratch_refer_observed(&good, "/owned/scratch"));
    for invalid in [
        serde_json::Value::Null,
        serde_json::json!([]),
        serde_json::json!({}),
        serde_json::json!({"abi":1,"status":"fully-enforced","referPaths":["/owned/scratch"]}),
        serde_json::json!({"abi":"2","status":"fully-enforced","referPaths":["/owned/scratch"]}),
    ] {
        assert!(!scratch_refer_observed(&invalid, "/owned/scratch"));
    }
    for status in [
        "error",
        "partially-enforced",
        "not-enforced",
        "not-requested",
    ] {
        let mut bad = good.clone();
        bad["status"] = serde_json::json!(status);
        assert!(!scratch_refer_observed(&bad, "/owned/scratch"));
    }
    for paths in [
        serde_json::Value::Null,
        serde_json::json!([]),
        serde_json::json!(["/other"]),
        serde_json::json!(["/owned/scratch", "/tmp"]),
        serde_json::json!("/owned/scratch"),
    ] {
        let mut bad = good.clone();
        bad["referPaths"] = paths;
        assert!(!scratch_refer_observed(&bad, "/owned/scratch"));
    }
    let f = Fixture::new(true);
    let mut plan = f.plan.clone();
    plan.mounts[0].write = false;
    plan.mounts[3].write = true;
    plan.scratch_refer = Some(plan.mounts[3].destination.clone());
    plan.validate(None).unwrap();
    std::thread::spawn(move || {
        let report = apply_native_ruleset(&plan).unwrap();
        assert!(report.refer_paths.is_empty());
        assert!(!scratch_refer_observed(
            &serde_json::to_value(report).unwrap(),
            plan.scratch_refer.as_ref().unwrap()
        ));
    })
    .join()
    .unwrap();
}

#[test]
fn scratch_refer_requires_exactly_one_qualified_writable_mount_and_enabled_landlock() {
    let f = Fixture::new(true);
    f.plan.validate(None).unwrap();
    for invalid in 0..5 {
        let mut plan = f.plan.clone();
        match invalid {
            0 => plan.scratch_refer = Some(f.root.join("input").to_str().unwrap().into()),
            1 => plan.mounts[1].write = true,
            2 => plan.landlock = "disabled".into(),
            3 => plan.sealed_executable_sha256 = None,
            _ => plan.mounts[0].write = false,
        }
        assert!(plan.validate(None).is_err());
    }
}
