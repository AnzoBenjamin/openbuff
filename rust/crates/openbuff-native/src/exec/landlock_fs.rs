//! Explicit Landlock ABI1 layer, with an opt-in ABI2 REFER grant for one private scratch.
//!
//! This whole module is gated behind `#[cfg(target_os = "linux")]` at its
//! declaration site (`exec/mod.rs`), so the `landlock` crate is only pulled in
//! on Linux and the rest of the crate compiles unchanged on macOS/Windows.
//!
//! The ruleset is applied to the CURRENT process BEFORE it `exec`s the target
//! (the restrictions are inherited across `exec`; see [`super::runner`]). We
//! select ABI1 read+write rights, plus ABI2 REFER only when the native plan
//! explicitly binds one qualified private writable scratch. Other mounts and
//! namespace-local /tmp and /dev do not gain REFER. Newer rights are unclaimed.

use std::fmt;

use landlock::{
    Access, AccessFs, CompatLevel, Compatible, PathBeneath, PathFd, Ruleset, RulesetAttr,
    RulesetCreatedAttr, RulesetError, RulesetStatus, ABI,
};

/// A hard configuration error building/applying the Landlock ruleset.
///
/// A kernel restriction outcome is reported separately by
/// [`apply_native_ruleset`]; errors retain their builder/syscall cause.
#[derive(Debug)]
pub enum LandlockError {
    /// A ruleset builder/syscall error from the `landlock` crate.
    Ruleset(RulesetError),
    /// An allow path could not be opened (e.g. it does not exist).
    PathFd { path: String, source: String },
}

impl fmt::Display for LandlockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LandlockError::Ruleset(e) => write!(f, "landlock ruleset error: {e}"),
            LandlockError::PathFd { path, source } => {
                write!(f, "cannot open allow path {path:?}: {source}")
            }
        }
    }
}

impl std::error::Error for LandlockError {}

impl From<RulesetError> for LandlockError {
    fn from(e: RulesetError) -> Self {
        LandlockError::Ruleset(e)
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLandlockReport {
    pub abi: u32,
    pub status: String,
    pub handled_rights: String,
    pub read_paths: Vec<String>,
    pub write_paths: Vec<String>,
    pub refer_paths: Vec<String>,
}

/// Exact pre-entry report predicate; a missing/partial ABI2 grant cannot
/// satisfy an operation even when the ordinary Landlock layer is optional.
pub(super) fn scratch_refer_observed(report: &serde_json::Value, scratch: &str) -> bool {
    report["abi"] == 2
        && report["status"] == "fully-enforced"
        && report["referPaths"] == serde_json::json!([scratch])
}

/// The native stub reports the selected rights exactly; Partial is never
/// upgraded to fully enforced. A requested scratch REFER requires ABI2.
/// Namespace confinement remains a distinct mechanism.
pub fn apply_native_ruleset(
    plan: &super::control::NativePlan,
) -> Result<NativeLandlockReport, LandlockError> {
    let abi = ABI::V1;
    let rights = AccessFs::from_all(abi);
    let handles = if plan.scratch_refer.is_some() {
        rights | AccessFs::Refer
    } else {
        rights
    };
    let builder = Ruleset::default();
    // Do not silently drop REFER on ABI1 kernels or apply no rules after an
    // optional setup failure. The monitor and host require the exact report
    // before committing this explicitly selected operation.
    let builder = if plan.scratch_refer.is_some() {
        builder.set_compatibility(CompatLevel::HardRequirement)
    } else {
        builder
    };
    let mut ruleset = builder.handle_access(handles)?.create()?;
    let mut read_paths = Vec::new();
    let mut write_paths = Vec::new();
    let mut refer_paths = Vec::new();
    for mount in &plan.mounts {
        let fd = PathFd::new(&mount.destination).map_err(|source| LandlockError::PathFd {
            path: mount.destination.clone(),
            source: source.to_string(),
        })?;
        use std::os::fd::{AsFd, AsRawFd};
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd.as_fd().as_raw_fd(), &mut stat) } != 0 {
            return Err(LandlockError::PathFd {
                path: mount.destination.clone(),
                source: std::io::Error::last_os_error().to_string(),
            });
        }
        let is_directory = stat.st_mode & libc::S_IFMT == libc::S_IFDIR;
        let mut allowed = if mount.write { rights } else { AccessFs::from_read(abi) };
        if !is_directory {
            allowed &= AccessFs::from_file(abi);
        }
        if mount.write
            && plan.scratch_refer.as_deref() == Some(mount.destination.as_str())
            && is_directory
        {
            refer_paths.push(mount.destination.clone());
            allowed |= AccessFs::Refer;
        }
        ruleset = ruleset.add_rule(PathBeneath::new(fd, allowed))?;
        if mount.write {
            write_paths.push(mount.destination.clone());
        } else {
            read_paths.push(mount.destination.clone());
        }
    }
    // Namespace-local temporary storage is an explicit writable grant. Minimal
    // dev/proc access supports ordinary runtimes inside the isolated namespace.
    for path in ["/tmp", "/dev"] {
        let fd = PathFd::new(path).map_err(|source| LandlockError::PathFd {
            path: path.into(),
            source: source.to_string(),
        })?;
        ruleset = ruleset.add_rule(PathBeneath::new(fd, rights))?;
        write_paths.push(path.into());
    }
    let fd = PathFd::new("/proc").map_err(|source| LandlockError::PathFd {
        path: "/proc".into(),
        source: source.to_string(),
    })?;
    ruleset = ruleset.add_rule(PathBeneath::new(fd, AccessFs::from_read(abi)))?;
    read_paths.push("/proc".into());
    let status = ruleset.restrict_self()?;
    let status = match status.ruleset {
        RulesetStatus::FullyEnforced => "fully-enforced",
        RulesetStatus::PartiallyEnforced => "partially-enforced",
        RulesetStatus::NotEnforced => "not-enforced",
    }
    .into();
    Ok(NativeLandlockReport {
        abi: if plan.scratch_refer.is_some() { 2 } else { 1 },
        status,
        handled_rights: format!("{handles:?}"),
        read_paths,
        write_paths,
        refer_paths,
    })
}

#[cfg(test)]
#[path = "landlock_fs_tests.rs"]
mod tests;
