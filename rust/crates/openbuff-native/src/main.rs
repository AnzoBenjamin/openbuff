//! Thin binary wrapper around the `openbuff_native` role dispatcher.
//!
//! Dispatch lives in `src/lib.rs`; the exec role enters its one-shot monitor.
//! This wrapper maps argv and returned outcomes to streams and exit codes.

use std::process::ExitCode;

use openbuff_native::{handle_role, parse_role, version_json, version_line, Role, RoleOutcome};

const USAGE: &str = "usage: openbuff-native <role>\n\nroles:\n  exec         job executor sandbox (P5-T1)\n  daemon       repository authority (--root R --state-dir S [--socket P])\n  infer        parse/inference tier (P9-T6)\n  plugin-host  plugin host (P5)\n  a11y         accessibility host (P5)\n  version      print sidecar protocol + crate version\n";

fn main() -> ExitCode {
    match std::env::args().nth(1).as_deref() {
        // `version` is not a Role: it is the handshake probe.
        Some("version") => {
            println!(
                "{}",
                if std::env::args().nth(2).as_deref() == Some("--json") {
                    version_json()
                } else {
                    version_line()
                }
            );
            ExitCode::SUCCESS
        }
        Some(arg) => match parse_role(arg) {
            #[cfg(any(unix, windows))]
            Some(Role::Daemon) if std::env::args().len() > 2 => {
                let rest: Vec<String> = std::env::args().skip(2).collect();
                ExitCode::from(openbuff_native::authority::server::run(&rest) as u8)
            }
            #[cfg(not(any(unix, windows)))]
            Some(Role::Daemon) if std::env::args().len() > 2 => {
                println!("{{\"ok\":false,\"role\":\"daemon\",\"error\":\"unsupported-platform\"}}");
                ExitCode::from(2)
            }
            Some(role) => match handle_role(role) {
                RoleOutcome::NotImplemented { line } | RoleOutcome::Refused { line } => {
                    println!("{line}");
                    ExitCode::from(2)
                }
            },
            None => {
                eprintln!("error: unknown role '{arg}'\n\n{USAGE}");
                ExitCode::from(1)
            }
        },
        None => {
            eprintln!("error: missing role\n\n{USAGE}");
            ExitCode::from(1)
        }
    }
}
