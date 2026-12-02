//! Role dispatch for the `openbuff-native` multi-call binary (SPEC D49).
//!
//! ONE binary, five roles: `exec`, `daemon`, `infer`, `plugin-host`, `a11y`.
//! The dispatch table lives here; `main.rs` maps version and unimplemented-role
//! outcomes to stdout/stderr plus a process exit code.
//!
//! Exit-code contract (fail-loud, never silently no-op):
//! - `version`       -> 0, one version line on stdout.
//! - `exec`          -> the one-shot monitor's result and exit code.
//! - `daemon`        -> the repository authority server when given `--root`/`--state-dir`;
//!                      with no arguments, 2 and one structured `arguments-required` line.
//! - remaining role  -> 2, one structured `not_implemented` JSON line on stdout.
//! - unknown/missing -> 1, usage line on stderr.
//!
//! The exec role runs a dedicated fd3/fd4 one-shot monitor. It retains its
//! target scope through entry, termination and reap; target streams stay raw.

/// The repository authority needs a private Unix socket, POSIX mode bits and
/// device/inode identity, so it exists only on Unix targets. Other targets get
/// a structured `unsupported-platform` refusal from the `daemon` role.
#[cfg(unix)]
pub mod authority;
pub mod exec;

/// The sidecar roles a single `openbuff-native` artifact can multiplex into
/// (SPEC D49).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Exec,
    Daemon,
    Infer,
    PluginHost,
    A11y,
}

impl Role {
    /// The exact argv spelling of this role (also the `role` field of the
    /// structured not-implemented line).
    pub fn name(self) -> &'static str {
        match self {
            Role::Exec => "exec",
            Role::Daemon => "daemon",
            Role::Infer => "infer",
            Role::PluginHost => "plugin-host",
            Role::A11y => "a11y",
        }
    }
}

/// What the dispatcher decided to do for a parsed role.
///
/// Deliberately not `Result`: a known-but-unimplemented role is a *defined*
/// outcome with a defined exit code (2), not an error path — fail-loud, but
/// structured.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoleOutcome {
    /// The role is recognized but not implemented yet (P5-T1+). Carries the
    /// pre-rendered JSON line for stdout.
    NotImplemented { line: String },
    /// The role is implemented but was started without what it needs.
    Refused { line: String },
}

/// Parse an argv role spelling into a [`Role`]. `None` = unknown/missing.
pub fn parse_role(arg: &str) -> Option<Role> {
    match arg {
        "exec" => Some(Role::Exec),
        "daemon" => Some(Role::Daemon),
        "infer" => Some(Role::Infer),
        "plugin-host" => Some(Role::PluginHost),
        "a11y" => Some(Role::A11y),
        _ => None,
    }
}

/// Dispatch a known role.
///
/// `Role::Exec` delegates to [`exec::run`], which never returns. `Role::Daemon`
/// is served by [`authority::server::run`] (the binary routes it before this
/// call when arguments are present). The remaining roles are still explicit
/// `not_implemented` outcomes (exit code 2) until their slices land.
pub fn handle_role(role: Role) -> RoleOutcome {
    match role {
        Role::Exec => exec::run(),
        Role::Daemon => RoleOutcome::Refused {
            line: "{\"ok\":false,\"role\":\"daemon\",\"error\":\"arguments-required\"}".to_string(),
        },
        Role::Infer | Role::PluginHost | Role::A11y => RoleOutcome::NotImplemented {
            line: not_implemented_line(role.name()),
        },
    }
}

/// The structured one-line JSON emitted for a recognized-but-unimplemented
/// role. Role names come from the fixed dispatch table, so no JSON escaping
/// is needed (and zero external deps is a charter requirement).
pub fn not_implemented_line(role_name: &str) -> String {
    format!("{{\"ok\":false,\"role\":\"{role_name}\",\"error\":\"not_implemented\"}}")
}

/// The `version` probe output: sidecar protocol version cross-checked against
/// the harness crate (compile-time path dependency), plus this crate's fixed
/// version. The host handshake (spawn -> `version` probe -> capability
/// negotiation) compares the protocol component literally.
pub fn version_line() -> String {
    format!(
        "openbuff-native protocol {} (crate version {})",
        openbuff_workspace_harness::workspace_protocol_version(),
        env!("CARGO_PKG_VERSION"),
    )
}

/// Separate bounded exec protocol registration. A probe is not a native job.
pub fn version_json() -> String {
    #[cfg(target_os = "linux")]
    let monotonic = Some(exec::control::monotonic_ns().to_string());
    #[cfg(not(target_os = "linux"))]
    let monotonic: Option<String> = None;
    let platform = if cfg!(all(
        target_os = "linux",
        target_arch = "x86_64",
        target_env = "gnu"
    )) {
        "linux-x64-gnu"
    } else {
        "unavailable"
    };
    serde_json::json!({"workspaceProtocol":openbuff_workspace_harness::workspace_protocol_version().to_string(),"execProtocol":"openbuff.exec.v1","crateVersion":env!("CARGO_PKG_VERSION"),"platform":platform,"monotonicNs":monotonic,"enforcementAvailable":false}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_known_role_parses() {
        assert_eq!(parse_role("exec"), Some(Role::Exec));
        assert_eq!(parse_role("daemon"), Some(Role::Daemon));
        assert_eq!(parse_role("infer"), Some(Role::Infer));
        assert_eq!(parse_role("plugin-host"), Some(Role::PluginHost));
        assert_eq!(parse_role("a11y"), Some(Role::A11y));
    }

    #[test]
    fn role_names_round_trip_through_parse() {
        for role in [
            Role::Exec,
            Role::Daemon,
            Role::Infer,
            Role::PluginHost,
            Role::A11y,
        ] {
            assert_eq!(parse_role(role.name()), Some(role));
        }
    }

    #[test]
    fn unknown_and_empty_roles_return_none() {
        assert_eq!(parse_role(""), None);
        assert_eq!(parse_role("bogus-role"), None);
        assert_eq!(parse_role("version"), None); // handled by main, not a role
        assert_eq!(parse_role("Exec"), None); // case-sensitive argv contract
        assert_eq!(parse_role("pluginhost"), None);
    }

    #[test]
    fn remaining_role_outcomes_are_structured_not_implemented() {
        // `Role::Exec` diverges into `exec::run`; `Role::Daemon` refuses without
        // arguments (tested below). These three are still unimplemented stubs.
        for role in [Role::Infer, Role::PluginHost, Role::A11y] {
            match handle_role(role) {
                RoleOutcome::NotImplemented { line } => {
                    assert_eq!(
                        line,
                        format!(
                            "{{\"ok\":false,\"role\":\"{}\",\"error\":\"not_implemented\"}}",
                            role.name()
                        )
                    );
                }
                other => panic!("expected not_implemented, got {other:?}"),
            }
        }
    }

    #[test]
    fn daemon_without_arguments_is_a_structured_refusal() {
        match handle_role(Role::Daemon) {
            RoleOutcome::Refused { line } => {
                assert_eq!(line, "{\"ok\":false,\"role\":\"daemon\",\"error\":\"arguments-required\"}");
            }
            other => panic!("expected refusal, got {other:?}"),
        }
    }

    #[test]
    fn not_implemented_line_is_valid_json_shape() {
        assert_eq!(
            not_implemented_line("exec"),
            "{\"ok\":false,\"role\":\"exec\",\"error\":\"not_implemented\"}"
        );
    }

    #[test]
    fn version_line_cross_checks_harness_protocol_version() {
        // Dynamic cross-check: if the harness bumps the protocol version, this
        // assertion moves with it instead of pinning a stale copy locally.
        let protocol = openbuff_workspace_harness::workspace_protocol_version();
        let line = version_line();
        assert!(
            line.starts_with(&format!("openbuff-native protocol {protocol} ")),
            "version line must lead with the harness protocol version, got: {line}"
        );
        assert!(line.contains("crate version"), "got: {line}");
    }
}
