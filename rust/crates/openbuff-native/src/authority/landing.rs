#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
#[cfg(unix)]
use std::process::{Command, Stdio};

use super::*;

#[cfg(unix)]
fn valid_oid(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(unix)]
fn git(root: &Path, index: &Path, args: &[&str], input: &[u8]) -> R<String> {
    let mut child = Command::new("/usr/bin/git")
        .current_dir(root)
        .env_clear()
        .env("GIT_DIR", root.join(".git"))
        .env("GIT_WORK_TREE", root)
        .env("GIT_INDEX_FILE", index)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ATTR_NOSYSTEM", "1")
        // Some system Git builds lack the CLI flag. Disallow all transports
        // even when Git does not recognize GIT_NO_LAZY_FETCH.
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_AUTHOR_NAME", "Openbuff")
        .env("GIT_AUTHOR_EMAIL", "landing@openbuff.local")
        .env("GIT_COMMITTER_NAME", "Openbuff")
        .env("GIT_COMMITTER_EMAIL", "landing@openbuff.local")
        .env("GIT_AUTHOR_DATE", "2000-01-01T00:00:00+00:00")
        .env("GIT_COMMITTER_DATE", "2000-01-01T00:00:00+00:00")
        .args([
            "--no-optional-locks",
            "--no-replace-objects",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.splitIndex=false",
            "-c",
            "core.sparseCheckout=false",
        ])
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let write = stdin.write_all(input);
    drop(stdin);
    let output = child.wait_with_output()?;
    if !output.status.success() {
        return Err(Refusal::new(
            "git-refused",
            format!("Git {} failed", args[0]),
        ));
    }
    write?;
    String::from_utf8(output.stdout)
        .map_err(|_| Refusal::new("git-refused", "Git returned an invalid response"))
}

#[cfg(windows)]
fn git(_root: &Path, _index: &Path, _args: &[&str], _input: &[u8]) -> R<String> {
    Err(Refusal::new("unsupported-capability", "Windows Git publication requires a trusted Git executable and metadata path"))
}

#[cfg(unix)]
struct Scratch(PathBuf);
#[cfg(unix)]
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Authority {
    pub(super) fn recover_landings(&mut self) -> R<()> {
        let pending = {
            let mut statement = self.conn.prepare(
                "SELECT i.seq, i.epoch, i.ticket, i.scope, i.basis, i.after_hash, i.detail
                 FROM journal i WHERE i.kind = 'landing-intent'
                 AND NOT EXISTS (SELECT 1 FROM journal o WHERE o.intent_seq = i.seq)",
            )?;
            let rows = statement
                .query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, String>(6)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for (intent, epoch, ticket, target_ref, base, commit, tree) in pending {
            let observed = git(
                &self.root,
                &self.state_dir.join("read-only-index"),
                &["show-ref", "--verify", "--hash", &target_ref],
                b"",
            )
            .ok();
            let observed = observed.as_deref().map(str::trim);
            let outcome = if observed == Some(commit.as_str()) {
                "landing-recovered-committed"
            } else {
                "landing-uncertain"
            };
            self.journal(
                epoch,
                Some(&ticket),
                outcome,
                Some(&target_ref),
                Some(&base),
                Some(&commit),
                observed,
                Some(&tree),
                Some(intent),
            )?;
        }
        Ok(())
    }
    #[cfg(windows)]
    pub(super) fn land(&mut self, _request: &Value) -> R<Value> {
        Err(Refusal::new("unsupported-capability", "Windows Git landing requires a trusted Git executable and metadata path"))
    }

    #[cfg(unix)]
    pub(super) fn land(&mut self, request: &Value) -> R<Value> {
        let record = self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        let generation = int_field(request, "generation")?;
        let id = text_field(request, "landingId")?;
        let base_ref = text_field(request, "baseRef")?;
        let base = text_field(request, "baseCommit")?;
        let expected_tree = text_field(request, "tree")?;
        if !valid_oid(id, 64)
            || ![40, 64].contains(&base.len())
            || !valid_oid(base, base.len())
            || !valid_oid(expected_tree, base.len())
            || !base_ref.starts_with("refs/heads/")
            || base_ref.len() > 166
            || !base_ref
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
        {
            return Err(Refusal::new(
                "bad-landing",
                "invalid landing or base identity",
            ));
        }
        let scope = format!(".openbuff/landings/{id}");
        self.resolve(&scope)?;
        self.require_ticket(ticket)?;
        self.check_lease(ticket, &scope, generation)?;
        self.validate_landing_lanes(request, &record, ticket, base)?;
        let target_ref = format!("refs/openbuff/landings/{id}");
        let git_dir = self.root.join(".git");
        let objects = git_dir.join("objects");
        if fs::canonicalize(&objects)? != objects
            || git_dir.join("commondir").exists()
            || objects.join("info/alternates").exists()
        {
            return Err(Refusal::new(
                "bad-landing",
                "external Git metadata is unavailable for landing",
            ));
        }
        let directory = self.state_dir.join(format!("landing-{}", random_hex(16)?));
        fs::DirBuilder::new().mode(0o700).create(&directory)?;
        let scratch = Scratch(directory);
        let index = scratch.0.join("index");
        let git = |args: &[&str], input: &[u8]| git(&self.root, &index, args, input);
        git(&["check-ref-format", base_ref], b"")?;
        let changes = request
            .get("changes")
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty() && items.len() <= 256)
            .ok_or_else(|| Refusal::new("bad-landing", "expected 1 to 256 landing paths"))?;
        let mut rows = Vec::new();
        let mut seen = std::collections::BTreeSet::new();
        let mut remaining = MAX_CONTENT_BYTES;
        for change in changes {
            let path = text_field(change, "path")?;
            if path.len() > 1024
                || path.chars().any(char::is_control)
                || path.contains('\\')
                || path.split('/').any(|p| {
                    p.is_empty() || p == "." || p == ".." || p.eq_ignore_ascii_case(".git")
                })
                || path == STORE_BINDING
                || !seen.insert(path)
            {
                return Err(Refusal::new(
                    "bad-landing",
                    "invalid, duplicate or reserved landing path",
                ));
            }
            let mode = text_field(change, "mode")?;
            let content = match mode {
                "0" if change.get("contentHex").is_none() => None,
                "100644" | "100755" | "120000" => {
                    let hex = change
                        .get("contentHex")
                        .and_then(Value::as_str)
                        .filter(|s| s.len() <= remaining * 2)
                        .and_then(hex_decode)
                        .ok_or_else(|| {
                            Refusal::new("bad-landing", "invalid landing content or byte budget")
                        })?;
                    remaining -= hex.len();
                    Some(hex)
                }
                _ => return Err(Refusal::new("bad-landing", "unsupported landing file mode")),
            };
            rows.push((path, mode, content));
        }
        git(&["read-tree", base], b"")?;
        let mut changes = String::new();
        rows.sort_by_key(|(_, _, data)| data.is_some());
        for (path, mode, content) in rows {
            let oid = match content {
                Some(bytes) => git(&["hash-object", "-w", "--stdin"], &bytes)?
                    .trim()
                    .to_string(),
                None => "0".repeat(base.len()),
            };
            changes.push_str(&format!("{mode} {oid}\t{path}\0"));
        }
        git(&["update-index", "-z", "--index-info"], changes.as_bytes())?;
        let tree = git(&["write-tree"], b"")?;
        if tree.trim() != expected_tree {
            return Err(Refusal::new(
                "landing-tree-mismatch",
                "the reconstructed tree differs from the selected preview",
            ));
        }
        let commit = git(
            &[
                "commit-tree",
                expected_tree,
                "-p",
                base,
                "-m",
                "Land Openbuff worktrees",
                "--no-gpg-sign",
            ],
            b"",
        )?;
        let commit = commit.trim();
        if !valid_oid(commit, base.len()) {
            return Err(Refusal::new("git-refused", "invalid integration commit"));
        }
        let already = git(&["show-ref", "--verify", "--hash", &target_ref], b"").ok();
        if already.as_deref().is_some_and(|oid| oid.trim() == commit) {
            return Ok(
                json!({"ref":target_ref,"commit":commit,"tree":expected_tree,"epoch":record.epoch,"alreadyPublished":true}),
            );
        }
        self.check_lease(ticket, &scope, generation)?;
        let reviewed =
            json!({"tree": expected_tree, "validations": request["validations"]}).to_string();
        let intent = self.journal(
            record.epoch,
            Some(ticket),
            "landing-intent",
            Some(&target_ref),
            Some(base),
            Some(commit),
            None,
            Some(&reviewed),
            None,
        )?;
        let commands = format!("start\noption no-deref\nverify {base_ref} {base}\noption no-deref\ncreate {target_ref} {commit}\nprepare\ncommit\n");
        if git(&["update-ref", "--stdin"], commands.as_bytes()).is_err() {
            self.journal(
                record.epoch,
                Some(ticket),
                "landing-conflict",
                Some(&target_ref),
                Some(base),
                Some(commit),
                None,
                Some(&reviewed),
                Some(intent),
            )?;
            return Err(Refusal::new(
                "landing-conflict",
                "the base ref moved or the landing ref already exists",
            ));
        }
        self.journal(
            record.epoch,
            Some(ticket),
            "landing-committed",
            Some(&target_ref),
            Some(base),
            Some(commit),
            Some(commit),
            Some(&reviewed),
            Some(intent),
        )?;
        Ok(
            json!({"ref":target_ref,"commit":commit,"tree":expected_tree,"epoch":record.epoch,"alreadyPublished":false}),
        )
    }
}

impl Authority {
    #[cfg(windows)]
    pub(super) fn publish_turn_snapshot(&mut self, _request: &Value) -> R<Value> {
        Err(Refusal::new("unsupported-capability", "Windows Git snapshot publication requires a trusted Git executable and metadata path"))
    }

    #[cfg(unix)]
    pub(super) fn publish_turn_snapshot(&mut self, request: &Value) -> R<Value> {
        let record = self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        self.require_ticket(ticket)?;
        let generation = int_field(request, "generation")?;
        self.check_lease(ticket, ".openbuff/turns", generation)?;
        let commit = text_field(request, "commit")?;
        let tree = text_field(request, "tree")?;
        let head = text_field(request, "head")?;
        let parent = match request.get("parent") {
            Some(Value::Null) => None,
            Some(Value::String(value)) => Some(value.as_str()),
            _ => {
                return Err(Refusal::new(
                    "invalid-snapshot",
                    "expected a snapshot parent or null",
                ))
            }
        };
        if ![40, 64].contains(&commit.len())
            || !valid_oid(commit, commit.len())
            || !valid_oid(tree, commit.len())
            || !valid_oid(head, commit.len())
            || parent.is_some_and(|p| !valid_oid(p, commit.len()))
        {
            return Err(Refusal::new(
                "invalid-snapshot",
                "invalid Git object identity",
            ));
        }
        let objects = self.root.join(".git/objects");
        if fs::canonicalize(&objects)? != objects || objects.join("info/alternates").exists() {
            return Err(Refusal::new(
                "invalid-snapshot",
                "external Git objects are unavailable for snapshot publication",
            ));
        }
        let _ = self.resolve(".openbuff/turns")?;
        let index = self.state_dir.join("read-only-index");
        let git = |args: &[&str], input: &[u8]| git(&self.root, &index, args, input);
        let metadata = git(&["show", "-s", "--format=%T %P", commit], b"")?;
        let mut fields = metadata.split_whitespace();
        if fields.next() != Some(tree) || fields.next() != parent || fields.next().is_some() {
            return Err(Refusal::new(
                "snapshot-basis-conflict",
                "commit differs from the captured tree or parent",
            ));
        }
        let target = "refs/openbuff/turns";
        let current = git(&["show-ref", "--verify", "--hash", target], b"").ok();
        if current
            .as_deref()
            .is_some_and(|found| found.trim() == commit)
        {
            return Ok(json!({"commit":commit,"epoch":record.epoch,"alreadyPublished":true}));
        }
        let empty = "0".repeat(commit.len());
        let expected = parent.unwrap_or(&empty);
        let intent = self.journal(
            record.epoch,
            Some(ticket),
            "snapshot-intent",
            Some(target),
            parent,
            Some(commit),
            None,
            Some(tree),
            None,
        )?;
        self.check_lease(ticket, ".openbuff/turns", generation)?;
        let controls = format!("start\nverify HEAD {head}\noption no-deref\nupdate {target} {commit} {expected}\nprepare\ncommit\n");
        if git(&["update-ref", "--stdin"], controls.as_bytes()).is_err() {
            self.journal(
                record.epoch,
                Some(ticket),
                "snapshot-conflict",
                Some(target),
                parent,
                Some(commit),
                None,
                Some(tree),
                Some(intent),
            )?;
            return Err(Refusal::new(
                "snapshot-basis-conflict",
                "HEAD or the snapshot ref changed",
            ));
        }
        self.journal(
            record.epoch,
            Some(ticket),
            "snapshot-committed",
            Some(target),
            parent,
            Some(commit),
            Some(commit),
            Some(tree),
            Some(intent),
        )?;
        if let Ok(history) = git(&["rev-list", "--max-count=51", target], b"") {
            let ids: Vec<&str> = history.lines().collect();
            if ids.len() == 51 && valid_oid(ids[49], commit.len()) {
                let _ = git(&["replace", "--graft", ids[49]], b"");
            }
        }
        Ok(json!({"commit":commit,"epoch":record.epoch,"alreadyPublished":false}))
    }
}
