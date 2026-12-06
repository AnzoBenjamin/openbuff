//! Windows authority admission uses OS handles and verified DACLs. POSIX mode
//! values are never used as proof that a Windows store or binding is private.
use super::super::*;
use super::super::{windows_fs, windows_security};

const READ_CONTROL: u32 = 0x0002_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const GENERIC_READ: u32 = 0x8000_0000;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CompareStringOrdinal(left: *const u16, left_len: i32, right: *const u16, right_len: i32, ignore_case: i32) -> i32;
}

fn handle_identity(file: &File) -> R<String> {
    Ok(windows_fs::identity_label(file)?)
}

pub(in super::super) fn random_hex(bytes: usize) -> R<String> {
    let mut buffer = vec![0; bytes];
    windows_security::random_bytes(&mut buffer)?;
    Ok(hex_encode(&buffer))
}

pub(in super::super) fn root_identity(root: &Path) -> R<String> {
    let (_, file) = windows_fs::open_root(root)?;
    handle_identity(&file)
}

pub(in super::super) fn open_root(root: &Path) -> R<File> {
    let (_, file) = windows_fs::open_root(root)?;
    if !file.metadata()?.is_dir() {
        return Err(Refusal::new("root-mismatch", "repository root is not a directory"));
    }
    validate_root(root, &file)?;
    Ok(file)
}

pub(in super::super) fn validate_root(root: &Path, held: &File) -> R<()> {
    let named = windows_fs::open_checked(root, FILE_READ_ATTRIBUTES, 3)?;
    if !named.metadata()?.is_dir() || handle_identity(&named)? != handle_identity(held)? {
        return Err(Refusal::new("root-mismatch", "the physical repository root changed"));
    }
    Ok(())
}

fn private_error(role: &str, error: std::io::Error) -> Refusal {
    Refusal::new("store-binding-mismatch", format!("{role}: {error}"))
        .with(json!({"objectRole": role}))
}
fn exclusive_gate(path: &Path) -> R<File> {
    windows_security::private_file(path, false).map_err(|error| {
        if matches!(error.raw_os_error(), Some(32) | Some(33)) {
            Refusal::new("authority-already-held", "another process holds this physical repository's authority gate")
        } else { private_error(path.file_name().and_then(|name| name.to_str()).unwrap_or("gate"), error) }
    })
}

pub(in super::super) fn open_repository_gate(root: &Path) -> R<(File, windows_fs::Parent)> {
    let parent = root.join(".openbuff");
    windows_security::provision_private_directory(&parent)
        .map_err(|error| private_error("repository-metadata-directory", error))?;
    let gate_path = parent.join("repository-authority-gate.lock");
    let held = windows_fs::hold_parent(&gate_path)?;
    let gate = exclusive_gate(&gate_path)?;
    Ok((gate, held))
}

pub(in super::super) fn open_store(state_dir: &Path) -> R<File> {
    windows_security::provision_private_directory(state_dir)
        .map_err(|error| private_error("state-directory", error))?;
    let gate = exclusive_gate(&state_dir.join("gate.lock"))?;
    // The database has an explicit owner as well as a private DACL. SQLite's
    // default security attributes inherit a DACL but use the token default
    // owner (which can be Administrators under elevation).
    let database = state_dir.join("authority.db");
    if !database.try_exists()? {
        drop(windows_security::private_file(&database, true)
            .map_err(|error| private_error("authority.db", error))?);
    }
    for name in ["authority.db", "authority.db-wal", "authority.db-shm", "authority.db-journal"] {
        let path = state_dir.join(name);
        if path.try_exists()? { drop(private_regular_file(&path, 0)?); }
    }
    // A nonempty database may open its WAL while reading its header, before
    // PRAGMA journal_mode returns. Provision missing WAL/SHM first in that case.
    if fs::metadata(&database)?.len() != 0 {
        prepare_sqlite_sidecars(state_dir)?;
    }
    Ok(gate)
}

fn prepare_sqlite_sidecars(state_dir: &Path) -> R<()> {
    for name in ["authority.db-wal", "authority.db-shm"] {
        let path = state_dir.join(name);
        if !path.try_exists()? {
            // CREATE_NEW never adopts or repairs an object that won this name.
            drop(windows_security::private_file(&path, true)
                .map_err(|error| private_error(name, error))?);
        }
        drop(private_regular_file(&path, 0)?);
    }
    Ok(())
}

pub(in super::super) fn prepare_sqlite_wal(conn: &Connection, state_dir: &Path) -> R<()> {
    // SQLite deletes a pre-existing WAL when the main database is empty
    // (pagerOpenWalIfPresent). On first creation, wait until the WAL-mode header
    // transaction is complete, then create both sidecars before schema writes.
    prepare_sqlite_sidecars(state_dir)?;
    let mut persist: std::ffi::c_int = 1;
    let status = unsafe {
        rusqlite::ffi::sqlite3_file_control(
            conn.handle(), c"main".as_ptr(), rusqlite::ffi::SQLITE_FCNTL_PERSIST_WAL,
            (&mut persist as *mut std::ffi::c_int).cast(),
        )
    };
    if status != rusqlite::ffi::SQLITE_OK {
        return Err(Refusal::new("store-error", format!("cannot retain private SQLite WAL/SHM: {status}")));
    }
    // PERSIST_WAL retains these exact owned files on close; a crash leaves them
    // too. Existing foreign owners or ACLs always fail admission above.
    Ok(())
}

fn private_regular_file(path: &Path, access: u32) -> R<File> {
    let share = if access & GENERIC_READ != 0 { 1 } else { 3 };
    let role = path.file_name().and_then(|name| name.to_str()).unwrap_or("private-file");
    let file = windows_fs::open_checked(path, access | READ_CONTROL | FILE_READ_ATTRIBUTES, share)
        .map_err(|error| private_error(role, error))?;
    windows_security::verify_private_handle(&file).map_err(|error| private_error(role, error))?;
    if !file.metadata()?.is_file() {
        return Err(Refusal::new("store-binding-mismatch", "private state object is not a regular file"));
    }
    Ok(file)
}

pub(in super::super) fn store_identity(state_dir: &Path) -> R<Value> {
    windows_security::verify_private_path(state_dir)
        .map_err(|error| private_error("state-directory", error))?;
    let file = private_regular_file(&state_dir.join("authority.db"), 0)?;
    Ok(json!({"schemaVersion": 1, "stateDir": fs::canonicalize(state_dir)?,
        "databaseIdentity": handle_identity(&file)?}))
}

pub(in super::super) fn read_store_binding(root: &Path) -> R<Option<Value>> {
    let path = root.join(STORE_BINDING);
    windows_security::verify_private_path(path.parent().unwrap())
        .map_err(|error| private_error("repository-metadata-directory", error))?;
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(private_error("repository-authority-store.json", error)),
        Ok(_) => {}
    }
    let mut file = private_regular_file(&path, GENERIC_READ)?;
    if file.metadata()?.len() > 8192 {
        return Err(Refusal::new("store-binding-mismatch", "store binding exceeds its bound"));
    }
    let mut bytes = Vec::new();
    (&mut file).take(8193).read_to_end(&mut bytes)?;
    if bytes.len() > 8192 {
        return Err(Refusal::new("store-binding-mismatch", "store binding exceeds its bound"));
    }
    Ok(Some(serde_json::from_slice(&bytes)
        .map_err(|error| Refusal::new("store-binding-mismatch", error.to_string()))?))
}

pub(in super::super) fn publish_store_binding(root: &Path, value: &Value) -> R<()> {
    let path = root.join(STORE_BINDING);
    windows_security::verify_private_path(path.parent().unwrap())
        .map_err(|error| private_error("repository-metadata-directory", error))?;
    let mut file = windows_security::private_file(&path, true)
        .map_err(|error| private_error("repository-authority-store.json", error))?;
    file.write_all(value.to_string().as_bytes())?;
    file.sync_all()?;
    Ok(())
}

fn same_windows_name(left: &str, right: &str) -> R<bool> {
    if left.is_empty() || right.is_empty() { return Ok(left == right); }
    let left: Vec<u16> = left.encode_utf16().collect();
    let right: Vec<u16> = right.encode_utf16().collect();
    let result = unsafe { CompareStringOrdinal(left.as_ptr(), left.len() as i32,
        right.as_ptr(), right.len() as i32, 1) };
    if result == 0 { return Err(std::io::Error::last_os_error().into()); }
    Ok(result == 2)
}

impl Authority {
    pub(in super::super) fn resolve(&self, scope: &str) -> R<PathBuf> {
        validate_root(&self.root, &self._root_gate)?;
        if scope.len() > 1024 || scope.is_empty() || scope.contains(['\\', '\0']) {
            return Err(Refusal::new("bad-scope", "scope must be a bounded normalized relative path"));
        }
        for part in scope.split('/') {
            windows_fs::validate_name(std::ffi::OsStr::new(part))
                .map_err(|error| Refusal::new("bad-scope", error.to_string()))?;
            let stem = part.split('.').next().unwrap_or("").trim_end_matches(' ').to_ascii_uppercase();
            if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
                || ["COM", "LPT"].iter().any(|prefix| stem.strip_prefix(*prefix)
                    .is_some_and(|tail| matches!(tail, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))) {
                return Err(Refusal::new("bad-scope", "DOS device aliases are not authority scopes"));
            }
            if part.eq_ignore_ascii_case(".git") || part.to_ascii_lowercase().starts_with(".openbuff-txn-") {
                return Err(Refusal::new("bad-scope", "scope points to reserved repository metadata"));
            }
        }
        for reserved in [STORE_BINDING, ".openbuff/repository-authority-gate.lock"] {
            if same_windows_name(scope, reserved)? || scope.to_ascii_lowercase().starts_with(&format!("{reserved}/")) {
                return Err(Refusal::new("bad-scope", "scope points to repository authority metadata"));
            }
        }
        // Missing names still need one fence: Windows compares names using its
        // ordinal case rules, while SQLite scope keys preserve their spelling.
        let mut query = self.conn.prepare("SELECT scope FROM leases WHERE scope != ?1")?;
        let mut rows = query.query([scope])?;
        while let Some(row) = rows.next()? {
            let existing: String = row.get(0)?;
            if same_windows_name(scope, &existing)? {
                return Err(Refusal::new("bad-scope", "scope aliases an existing lease spelling"));
            }
            // Also fence alternate casing of a missing shared parent.
            let left: Vec<&str> = scope.split('/').collect();
            let right: Vec<&str> = existing.split('/').collect();
            for (a, b) in left.iter().zip(&right) {
                if !same_windows_name(a, b)? { break; }
                if a != b {
                    return Err(Refusal::new("bad-scope", "scope aliases an existing lease parent spelling"));
                }
            }
        }
        let mut candidate = self.root.clone();
        let mut held = Vec::new();
        let parts: Vec<&str> = scope.split('/').collect();
        let mut missing = false;
        for (index, part) in parts.iter().enumerate() {
            candidate.push(part);
            if missing { continue; }
            let file = match windows_fs::open_checked(&candidate, FILE_READ_ATTRIBUTES, 3) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => { missing = true; continue; }
                Err(error) => return Err(Refusal::new("scope-escapes-root", error.to_string())),
            };
            let directory = index + 1 < parts.len();
            windows_fs::check_handle(&file, directory)
                .map_err(|error| Refusal::new("bad-scope", error.to_string()))?;
            if windows_fs::final_path(&file)?.file_name() != Some(std::ffi::OsStr::new(part)) {
                return Err(Refusal::new("bad-scope", "scope differs from its canonical Windows spelling"));
            }
            held.push(file);
        }
        // A state directory located under the repository is never editable.
        let state = self.state_dir.to_string_lossy();
        let target = candidate.to_string_lossy();
        for (at, _) in target.char_indices().filter(|(_, c)| *c == '\\') {
            if same_windows_name(&target[..at], &state)? {
                return Err(Refusal::new("bad-scope", "scope points to the authority store"));
            }
        }
        if same_windows_name(&target, &state)? {
            return Err(Refusal::new("bad-scope", "scope points to the authority store"));
        }
        Ok(candidate)
    }

    pub(in super::super) fn observe(&self, scope: &str) -> R<Option<String>> {
        let path = self.resolve(scope)?;
        // Missing intermediate parents are an absent basis. Existing parents
        // and the target are checked and retained by the Windows helper.
        match windows_fs::read_path(&path, MAX_CONTENT_BYTES) {
            Ok(snapshot) => Ok(snapshot.map(|file| file.hash)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub(in super::super) fn commit(&mut self, request: &Value) -> R<Value> {
        self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        self.require_ticket(ticket)?;
        let scope = text_field(request, "scope")?;
        let content = request.get("contentHex").and_then(Value::as_str)
            .ok_or_else(|| Refusal::new("bad-request", "`contentHex` must be a hex string"))?;
        if content.len() > MAX_CONTENT_BYTES * 2 {
            return Err(Refusal::new("content-too-large", "content exceeds the authority byte cap"));
        }
        let content_bytes = hex_decode(content).ok_or_else(|| Refusal::new("bad-request", "`contentHex` is not valid lowercase hex"))?;
        let basis = match request.get("basis") {
            None | Some(Value::Null) => Value::Null,
            Some(Value::String(value)) => json!(value),
            _ => return Err(Refusal::new("bad-request", "`basis` must be a sha256 label or null")),
        };
        // The legacy single-file operation uses the guarded group writer, so
        // handle ownership and recovery are identical for every Windows write.
        let id = format!("single-{}", random_hex(24)?);
        let mut outcome = self.commit_transaction(&json!({
            "op":"commit-transaction", "epoch":request.get("epoch"), "ticket":ticket,
            "transactionId":id, "changes":[{"scope":scope,
                "generation":request.get("generation"), "basis":basis, "contentHex":content}]
        }))?;
        if outcome["status"] != "committed" {
            return Err(Refusal::new("transaction-recovery-required", "guarded commit did not confirm publication")
                .with(outcome));
        }
        let seq: i64 = self.conn.query_row("SELECT MAX(seq) FROM journal WHERE scope=?1", [&id], |row| row.get(0))?;
        outcome["seq"] = json!(seq);
        outcome["scope"] = json!(scope);
        outcome["afterHash"] = json!(sha256_label(&content_bytes));
        outcome["epoch"] = request["epoch"].clone();
        Ok(outcome)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture { base: PathBuf, root: PathBuf, state: PathBuf }
    impl Fixture {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!("openbuff-core-{}", random_hex(12).unwrap()));
            windows_security::provision_private_directory(&base).unwrap();
            let root = base.join("repo");
            let state = base.join("state");
            windows_security::provision_private_directory(&root).unwrap();
            Self { base, root, state }
        }
        fn open(&self) -> Authority { Authority::open(&self.root, &self.state, system_clock()).unwrap() }
    }
    impl Drop for Fixture {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.base); }
    }
    fn call(authority: &mut Authority, request: Value) -> Value {
        authority.handle(&mut Session { hello: true }, &request)
    }
    fn activate(authority: &mut Authority) -> (i64, String) {
        assert_eq!(call(authority, json!({"op":"quiesce"}))["ok"], true);
        let active = call(authority, json!({"op":"activate","expectedEpoch":1,
            "legacy":{"unresolvedTransactions":0,"childState":0}}));
        assert_eq!(active["ok"], true, "{active}");
        let ticket = call(authority, json!({"op":"register","sessionId":"s","runId":"r","turnId":"t",
            "taskId":"k","actionId":"a","attemptId":"w1"}));
        (active["epoch"].as_i64().unwrap(), ticket["ticket"].as_str().unwrap().to_owned())
    }
    fn lease(authority: &mut Authority, epoch: i64, ticket: &str, scope: &str) -> Value {
        call(authority, json!({"op":"lease-acquire","epoch":epoch,"ticket":ticket,"scope":scope,"ttlMs":60000}))
    }

    #[test]
    fn windows_ordinal_alias_rules_include_non_ascii_and_missing_names() {
        assert!(same_windows_name("", "").unwrap());
        assert!(!same_windows_name("", "name").unwrap());
        assert!(same_windows_name("Folder/Ä.txt", "folder/ä.TXT").unwrap());
        assert!(!same_windows_name("a/file", "b/file").unwrap());
    }

    #[test]
    fn windows_crash_store_child() {
        let Some(base) = std::env::var_os("OPENBUFF_WINDOWS_CRASH_STORE_FIXTURE") else { return; };
        windows_security::enable_security_privilege().unwrap();
        let base = PathBuf::from(base);
        let root = base.join("repo");
        let state = base.join("authority/state");
        let mut authority = Authority::open(&root, &state, system_clock()).unwrap();
        let (epoch, ticket) = activate(&mut authority);
        let mut changes = Vec::new();
        for (scope, before, after) in [
            ("first.txt", Some(&b"before"[..]), Some(&b"after"[..])),
            ("created.txt", None, Some(&b"created"[..])),
            ("second.txt", Some(&b"second"[..]), None),
        ] {
            let leased = lease(&mut authority, epoch, &ticket, scope);
            assert_eq!(leased["ok"], true, "{leased}");
            changes.push(json!({"scope":scope,"generation":leased["generation"],
                "basis":before.map(sha256_label),"contentHex":after.map(hex_encode),"requireParent":true}));
        }
        let request = json!({"op":"commit-transaction","epoch":epoch,"ticket":ticket,
            "transactionId":"ordinary-root-group","changes":changes});
        let result = call(&mut authority, request.clone());
        assert_eq!(result["status"], "committed", "{result}");
        let mut stale = request;
        stale["transactionId"] = json!("stale-group");
        let rejected = call(&mut authority, stale);
        assert_eq!(rejected["error"], "basis-conflict", "{rejected}");
        assert_eq!(fs::read(root.join("created.txt")).unwrap(), b"created");
        // Check while SQLite is live: graceful close used to delete the only
        // evidence of default-owner sidecars and let the Rust tests pass.
        for name in ["authority.db", "authority.db-wal", "authority.db-shm"] {
            drop(private_regular_file(&state.join(name), 0).unwrap());
        }
        drop(private_regular_file(&root.join(STORE_BINDING), 0).unwrap());
        let mut receipt = windows_security::private_file(&base.join("receipt"), true).unwrap();
        receipt.write_all(authority.record().unwrap().repository_id.as_bytes()).unwrap();
        receipt.sync_all().unwrap();
        // Process exit closes OS handles without sqlite3_close/checkpoint or
        // Rust destructors, as in the SDK's SIGKILL/TerminateProcess stop.
        std::process::exit(0);
    }

    #[test]
    fn windows_ordinary_root_group_survives_process_exit_with_private_sidecars() {
        let base = std::env::temp_dir().join(format!("openbuff-crash-store-{}", random_hex(12).unwrap()));
        let fixture = Fixture { root: base.join("repo"), state: base.join("authority/state"), base };
        // Match Node mkdtemp/mkdir: no private OICI grants on the workspace or
        // outer state parent. On an elevated runner, default owner can be BA.
        fs::create_dir_all(&fixture.root).unwrap();
        fs::create_dir(fixture.base.join("authority")).unwrap();
        fs::write(fixture.root.join("first.txt"), b"before").unwrap();
        fs::write(fixture.root.join("second.txt"), b"second").unwrap();
        // libtest names omit the crate prefix included by module_path!().
        let child_test = format!("{}::windows_crash_store_child", module_path!().split_once("::").unwrap().1);
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &child_test, "--nocapture"])
            .env("OPENBUFF_WINDOWS_CRASH_STORE_FIXTURE", &fixture.base)
            .output().unwrap();
        assert!(child.status.success(), "child failed: {}\n{}", String::from_utf8_lossy(&child.stdout), String::from_utf8_lossy(&child.stderr));
        let repository = fs::read_to_string(fixture.base.join("receipt")).unwrap();
        for name in ["authority.db", "authority.db-wal", "authority.db-shm"] {
            drop(private_regular_file(&fixture.state.join(name), 0).unwrap());
        }
        let identity = store_identity(&fixture.state).unwrap();
        let mut authority = fixture.open();
        assert_eq!(authority.record().unwrap().repository_id, repository);
        assert_eq!(authority.record().unwrap().epoch, 2);
        assert_eq!(fs::read(fixture.root.join("first.txt")).unwrap(), b"after");
        assert_eq!(fs::read(fixture.root.join("created.txt")).unwrap(), b"created");
        assert!(!fixture.root.join("second.txt").exists());
        assert_eq!(call(&mut authority, json!({"op":"recover-transactions","epoch":2}))["ok"], true);
        drop(authority);
        // Clean close must retain the explicit owner too, and the database ID
        // in the immutable repository binding must stay unchanged.
        for name in ["authority.db-wal", "authority.db-shm"] {
            drop(private_regular_file(&fixture.state.join(name), 0).unwrap());
        }
        assert_eq!(store_identity(&fixture.state).unwrap(), identity);
        let authority = fixture.open();
        assert_eq!(authority.record().unwrap().repository_id, repository);
        drop(authority);
        // Simulate a clean SQLite client that removed its auxiliary files.
        // Admission must recreate missing sidecars before reading a WAL header.
        for name in ["authority.db-wal", "authority.db-shm"] {
            fs::remove_file(fixture.state.join(name)).unwrap();
        }
        let authority = fixture.open();
        for name in ["authority.db-wal", "authority.db-shm"] {
            drop(private_regular_file(&fixture.state.join(name), 0).unwrap());
        }
        drop(authority);
    }

    #[test]
    fn windows_foreign_sidecar_acl_is_named_and_never_repaired() {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;
        #[link(name = "advapi32")]
        unsafe extern "system" {
            fn ConvertStringSecurityDescriptorToSecurityDescriptorW(text: *const u16, revision: u32,
                descriptor: *mut *mut c_void, length: *mut u32) -> i32;
            fn SetKernelObjectSecurity(handle: *mut c_void, information: u32, descriptor: *const c_void) -> i32;
        }
        #[link(name = "kernel32")]
        unsafe extern "system" { fn LocalFree(memory: *mut c_void) -> *mut c_void; }
        for name in ["authority.db-wal", "authority.db-shm", "authority.db-journal"] {
            let fixture = Fixture::new();
            drop(fixture.open());
            let path = fixture.state.join(name);
            if !path.exists() { drop(windows_security::private_file(&path, true).unwrap()); }
            let file = windows_fs::open_checked(&path, 0x60080, 3).unwrap();
            let sid = windows_security::current_sid_string().unwrap();
            let sddl: Vec<u16> = format!("D:P(A;;FA;;;{sid})(A;;FR;;;WD)").encode_utf16().chain(Some(0)).collect();
            let mut sd = std::ptr::null_mut();
            assert_ne!(unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), 1, &mut sd, std::ptr::null_mut()) }, 0);
            let status = unsafe { SetKernelObjectSecurity(file.as_raw_handle(), 4 | 0x80000000, sd) };
            unsafe { LocalFree(sd); }
            assert_ne!(status, 0);
            let before = windows_security::security_descriptor_bytes(&file).unwrap();
            let error = Authority::open(&fixture.root, &fixture.state, system_clock()).err().unwrap();
            assert_eq!(error.code, "store-binding-mismatch", "{error:?}");
            assert_eq!(error.extra.unwrap()["objectRole"], name);
            assert!(error.message.contains("outside the current user"), "{}", error.message);
            assert_eq!(windows_security::security_descriptor_bytes(&file).unwrap(), before);
        }
    }

    #[test]
    fn windows_gate_and_store_binding_survive_restart() {
        let fixture = Fixture::new();
        let mut authority = fixture.open();
        let (epoch, ticket) = activate(&mut authority);
        assert_eq!(lease(&mut authority, epoch, &ticket, "file.txt")["generation"], 1);
        let repository = authority.record().unwrap().repository_id;
        assert_eq!(Authority::open(&fixture.root, &fixture.base.join("other"), system_clock())
            .err().unwrap().code, "authority-already-held");
        assert!(!fixture.base.join("other").exists());
        let status = call(&mut authority, json!({"op":"status"}));
        assert_eq!(PathBuf::from(status["root"].as_str().unwrap()), wire_root(&fs::canonicalize(&fixture.root).unwrap()));
        assert!(!status["root"].as_str().unwrap().starts_with(r"\\?\"));
        drop(authority);
        assert_eq!(Authority::open(&fixture.root, &fixture.base.join("other"), system_clock())
            .err().unwrap().code, "store-binding-mismatch");
        let mut authority = fixture.open();
        assert_eq!(authority.record().unwrap().repository_id, repository);
        assert_eq!(authority.record().unwrap().epoch, epoch);
        assert_eq!(lease(&mut authority, epoch, &ticket, "file.txt")["generation"], 1);
    }

    #[test]
    fn windows_scopes_refuse_devices_streams_aliases_and_metadata() {
        let fixture = Fixture::new();
        let mut authority = fixture.open();
        let (epoch, ticket) = activate(&mut authority);
        for scope in ["../outside", "NUL", "COM¹.txt", "LPT²", "CON .txt", "file:stream", "file.", "file ", "a//b", "a\\b",
            ".GIT/config", STORE_BINDING, ".openbuff/repository-authority-gate.lock"] {
            let result = lease(&mut authority, epoch, &ticket, scope);
            assert_eq!(result["ok"], false, "{scope}: {result}");
        }
        assert_eq!(lease(&mut authority, epoch, &ticket, "Future/file.txt")["ok"], true);
        assert_eq!(lease(&mut authority, epoch, &ticket, "future/file.txt")["error"], "bad-scope");
        assert_eq!(lease(&mut authority, epoch, &ticket, "future/other.txt")["error"], "bad-scope");
        fs::write(fixture.root.join("Canonical.txt"), b"basis").unwrap();
        assert!(authority.resolve("canonical.txt").is_err());
        assert!(authority.resolve("Canonical.txt").is_ok());
        assert_eq!(call(&mut authority, json!({"op":"land"}))["error"], "unsupported-capability");
        assert_eq!(call(&mut authority, json!({"op":"snapshot-publish"}))["error"], "unsupported-capability");
    }

    #[test]
    fn windows_legacy_commit_uses_guarded_transaction_and_preserves_foreign_bytes() {
        let fixture = Fixture::new();
        let mut authority = fixture.open();
        let (epoch, ticket) = activate(&mut authority);
        assert_eq!(lease(&mut authority, epoch, &ticket, "file.txt")["generation"], 1);
        let commit = |authority: &mut Authority, content: &[u8], basis: Value| call(authority, json!({
            "op":"commit","epoch":epoch,"ticket":ticket,"scope":"file.txt","generation":1,
            "contentHex":hex_encode(content),"basis":basis}));
        let first = commit(&mut authority, b"ours", Value::Null);
        assert_eq!(first["ok"], true, "{first}");
        assert_eq!(first["afterHash"], sha256_label(b"ours"));
        let count: i64 = authority.conn.query_row("SELECT COUNT(*) FROM file_transactions WHERE phase='committed'", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 1);
        fs::write(fixture.root.join("file.txt"), b"foreign").unwrap();
        let conflict = commit(&mut authority, b"lost", first["afterHash"].clone());
        assert_eq!(conflict["error"], "basis-conflict", "{conflict}");
        assert_eq!(fs::read(fixture.root.join("file.txt")).unwrap(), b"foreign");
        let large = fixture.root.join("large");
        File::create(&large).unwrap().set_len(MAX_CONTENT_BYTES as u64 + 1).unwrap();
        assert!(authority.observe("large").is_err());
    }

    #[test]
    fn windows_sqlite_children_index_and_run_events_persist() {
        let fixture = Fixture::new();
        let mut authority = fixture.open();
        let (epoch, ticket) = activate(&mut authority);
        let record = authority.record().unwrap();
        let scope = json!({"repositoryId":record.repository_id,"worktreeId":record.namespace});
        let result = call(&mut authority, json!({"op":"index-batch","epoch":epoch,"ticket":ticket,
            "puts":[{"scope":scope,"table":"state","key":"head","value":{"generation":1}}]}));
        assert_eq!(result["committed"], true, "{result}");
        let child = call(&mut authority, json!({"op":"child-register","epoch":epoch,"childId":"child",
            "kind":"supervised","owner":"lead","ownerSecret":"a".repeat(64),"runId":"child-run",
            "parentId":"parent","ttlMs":60000}));
        assert_eq!(child["ok"], true, "{child}");
        let event = call(&mut authority, json!({"op":"publish-run-event","epoch":epoch,"ticket":ticket,"runId":"r",
            "eventId":"00000000-0000-0000-0000-000000000001","event":{"eventType":"step_boundary","stepNumber":1}}));
        assert_eq!(event["ok"], true, "{event}");
        drop(authority);
        let mut authority = fixture.open();
        assert_eq!(call(&mut authority, json!({"op":"index-query","epoch":epoch,"scope":scope,"table":"state"}))["records"][0]["value"], json!({"generation":1}));
        assert_eq!(call(&mut authority, json!({"op":"child-inventory"}))["unresolved"], 1);
        assert_eq!(call(&mut authority, json!({"op":"read-run-events","epoch":epoch,"runId":"r"}))["events"].as_array().unwrap().len(), 1);
    }
}

/// Node's fs.realpath normally reports a DOS path without the Win32 extended
/// prefix. Only local drive paths are admitted by windows_fs.
pub(in super::super) fn wire_root(root: &Path) -> PathBuf {
    let text = root.to_string_lossy();
    PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text))
}
