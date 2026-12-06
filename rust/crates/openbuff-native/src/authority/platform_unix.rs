//! Existing Unix authority behavior, isolated from the portable SQLite core.
use super::super::*;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};

pub(in super::super) fn random_hex(bytes: usize) -> R<String> {
    let mut buffer = vec![0u8; bytes];
    File::open("/dev/urandom")?.read_exact(&mut buffer)?;
    Ok(hex_encode(&buffer))
}

pub(in super::super) fn root_identity(root: &Path) -> R<String> {
    let meta = fs::metadata(root)?;
    Ok(format!("{}:{}", meta.dev(), meta.ino()))
}

pub(in super::super) fn store_identity(state_dir: &Path) -> R<Value> {
    let database = state_dir.join("authority.db");
    let info = fs::symlink_metadata(&database)?;
    if !info.is_file() || info.nlink() != 1 {
        return Err(Refusal::new("store-binding-mismatch", "repository authority database is not a private regular file"));
    }
    Ok(json!({
        "schemaVersion": 1,
        "stateDir": fs::canonicalize(state_dir)?,
        "databaseIdentity": format!("{}:{}", info.dev(), info.ino()),
    }))
}

pub(in super::super) fn read_store_binding(root: &Path) -> R<Option<Value>> {
    let binding = root.join(STORE_BINDING);
    let metadata_dir = binding.parent().unwrap();
    match fs::symlink_metadata(metadata_dir) {
        Ok(info) if info.is_dir() && info.uid() == fs::metadata(root)?.uid() => {}
        Ok(_) => return Err(Refusal::new("store-binding-mismatch", "repository authority metadata directory was replaced")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let info = match fs::symlink_metadata(&binding) {
        Ok(info) => info,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !info.is_file() || info.nlink() != 1 || info.mode() & 0o077 != 0
        || info.uid() != fs::metadata(root)?.uid() || info.len() > 8192
    {
        return Err(Refusal::new("store-binding-mismatch", "repository authority store binding is not private"));
    }
    Ok(Some(serde_json::from_slice(&fs::read(binding)?)
        .map_err(|error| Refusal::new("store-binding-mismatch", error.to_string()))?))
}

pub(in super::super) fn publish_store_binding(root: &Path, value: &Value) -> R<()> {
    let binding = root.join(STORE_BINDING);
    let parent = binding.parent().unwrap();
    if !parent.exists() {
        fs::DirBuilder::new().mode(0o700).create(parent)?;
        File::open(root)?.sync_all()?;
    }
    let mut file = OpenOptions::new().create_new(true).write(true).mode(0o600).open(&binding)?;
    file.write_all(value.to_string().as_bytes())?;
    file.sync_all()?;
    File::open(parent)?.sync_all()?;
    Ok(())
}

pub(in super::super) fn open_root(root: &Path) -> R<File> {
    let root_gate = File::open(root)?;
    validate_root(root, &root_gate)?;
    lock_gate(&root_gate, "another process holds this physical repository's authority gate")?;
    Ok(root_gate)
}

pub(in super::super) fn validate_root(root: &Path, root_gate: &File) -> R<()> {
    let held = root_gate.metadata()?;
    let named = fs::symlink_metadata(root)?;
    if !named.is_dir() || (held.dev(), held.ino()) != (named.dev(), named.ino()) {
        return Err(Refusal::new("root-mismatch", "the physical repository root changed"));
    }
    Ok(())
}

pub(in super::super) fn open_store(state_dir: &Path) -> R<File> {
    fs::create_dir_all(state_dir)?;
    fs::set_permissions(state_dir, fs::Permissions::from_mode(0o700))?;
    let gate = OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .mode(0o600).open(state_dir.join("gate.lock"))?;
    lock_gate(&gate, "another process holds this repository's authority gate")?;
    Ok(gate)
}

fn lock_gate(file: &File, message: &str) -> R<()> {
    match file.try_lock() {
        Ok(()) => Ok(()),
        Err(std::fs::TryLockError::WouldBlock) => Err(Refusal::new("authority-already-held", message)),
        Err(std::fs::TryLockError::Error(error)) => Err(error.into()),
    }
}

pub(in super::super) fn wire_root(root: &Path) -> PathBuf { root.to_path_buf() }
