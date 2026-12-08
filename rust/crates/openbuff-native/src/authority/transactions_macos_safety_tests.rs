use super::*;

#[test]
fn cancelled_checkpoint_preserves_metadata_link_count_and_generation() {
    let mut f = Fixture::new();
    fs::write(f.root.join("file"), b"original").unwrap();
    decorate(&f.root.join("file"));
    let before = file_identity(&f.root.join("file")).unwrap();
    let stat = fs::metadata(f.root.join("file")).unwrap();
    let generation = (
        stat.nlink(),
        stat.ctime(),
        stat.ctime_nsec(),
        stat.mtime(),
        stat.mtime_nsec(),
    );
    let row = f.row("file", Some(b"after"));
    let request = json!({"op":"commit-transaction-with-publication-check","epoch":2,"ticket":f.ticket,
        "transactionId":"cancel","changes":[row]});
    let root = f.root.clone();
    let state = f.state.clone();
    let result = f
        .authority
        .handle_with_publication_check(&mut f.session, &request, &mut || {
            assert_eq!(file_identity(&root.join("file")).unwrap(), before);
            let stat = fs::metadata(root.join("file")).unwrap();
            assert_eq!(
                (
                    stat.nlink(),
                    stat.ctime(),
                    stat.ctime_nsec(),
                    stat.mtime(),
                    stat.mtime_nsec()
                ),
                generation
            );
            let state: (String, i64) = Connection::open(state.join("authority.db"))
                .unwrap()
                .query_row(
                    "SELECT phase,attempted FROM file_transactions WHERE id='cancel'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(state, ("preparing".into(), 0));
            Err(Refusal::new("cancelled", "test cancellation"))
        });
    assert_eq!(result["error"], "cancelled");
    assert_eq!(file_identity(&f.root.join("file")).unwrap(), before);
    assert!(fs::read_dir(&f.root).unwrap().all(|entry| !entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".openbuff-txn-")));
    f.finish();
}

#[test]
fn checkpoint_refuses_parent_symlink_replacement_without_touching_outside() {
    let mut f = Fixture::new();
    fs::create_dir(f.root.join("parent")).unwrap();
    fs::write(f.root.join("parent/file"), b"original").unwrap();
    let row = f.row("parent/file", Some(b"after"));
    let request = json!({"op":"commit-transaction-with-publication-check","epoch":2,"ticket":f.ticket,
        "transactionId":"parent","changes":[row]});
    let root = f.root.clone();
    let outside = f.base.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("file"), b"outside").unwrap();
    let result = f
        .authority
        .handle_with_publication_check(&mut f.session, &request, &mut || {
            fs::rename(root.join("parent"), root.join("retained")).unwrap();
            symlink(&outside, root.join("parent")).unwrap();
            Ok(())
        });
    assert_eq!(result["status"], "aborted", "{result}");
    assert_eq!(fs::read(outside.join("file")).unwrap(), b"outside");
    assert_eq!(fs::read(f.root.join("retained/file")).unwrap(), b"original");
    f.finish();
}

#[test]
fn unsupported_flags_refuse_entire_group_before_any_live_effect() {
    let mut f = Fixture::new();
    for name in ["first", "immutable"] {
        fs::write(f.root.join(name), b"original").unwrap();
    }
    let first = f.row("first", Some(b"after"));
    let second = f.row("immutable", None);
    let before = file_identity(&f.root.join("first")).unwrap();
    let file = File::open(f.root.join("immutable")).unwrap();
    assert_eq!(
        unsafe { libc::fchflags(file.as_raw_fd(), libc::UF_IMMUTABLE) },
        0
    );
    let result = f.authority.handle(
        &mut f.session,
        &json!({"op":"commit-transaction","epoch":2,
        "ticket":f.ticket,"transactionId":"immutable","changes":[first,second]}),
    );
    // Clear before assertions so a failed assertion cannot leave an immutable fixture.
    assert_eq!(unsafe { libc::fchflags(file.as_raw_fd(), 0) }, 0);
    assert_eq!(result["error"], "unsupported-file-metadata");
    assert_eq!(file_identity(&f.root.join("first")).unwrap(), before);
    assert_eq!(fs::read(f.root.join("immutable")).unwrap(), b"original");
    let count: i64 = f
        .authority
        .conn
        .query_row("SELECT COUNT(*) FROM file_transactions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
    f.finish();
}

#[test]
fn metadata_move_requires_exact_same_group_deletion_and_binds_fingerprint() {
    let mut f = Fixture::new();
    fs::write(f.root.join("source"), b"original").unwrap();
    let source = f.row("source", None);
    let mut destination = f.row("destination", Some(b"original"));
    destination["securityFrom"] = json!("source");
    for changes in [
        vec![destination.clone()],
        vec![
            {
                let mut replacement = source.clone();
                replacement["contentHex"] = json!(hex_encode(b"replacement"));
                replacement
            },
            destination.clone(),
        ],
        vec![source.clone(), {
            let mut invalid = destination.clone();
            invalid["basis"] = json!(sha256_label(b"original"));
            invalid
        }],
    ] {
        let result = f.authority.handle(
            &mut f.session,
            &json!({"op":"commit-transaction","epoch":2,
            "ticket":f.ticket,"transactionId":random_hex(8).unwrap(),"changes":changes}),
        );
        assert_eq!(result["error"], "bad-transaction", "{result}");
    }
    let request = json!({"op":"commit-transaction","epoch":2,"ticket":f.ticket,
        "transactionId":"move","changes":[source,destination]});
    assert_eq!(f.call(request.clone())["status"], "committed");
    let mut changed = request;
    changed["changes"][1]["securityFrom"] = json!("other");
    let result = f.authority.handle(&mut f.session, &changed);
    assert_eq!(result["error"], "transaction-identity-conflict");
    f.finish();
}

#[test]
fn interrupted_multi_group_restores_all_original_inodes_metadata_and_absence() {
    let mut f = Fixture::new();
    for name in ["replace", "delete"] {
        fs::write(f.root.join(name), b"original").unwrap();
        decorate(&f.root.join(name));
    }
    let replace = file_identity(&f.root.join("replace")).unwrap();
    let delete = file_identity(&f.root.join("delete")).unwrap();
    let mut stages = Vec::new();
    for (scope, bytes) in [
        ("replace", Some(b"after".as_slice())),
        ("delete", None),
        ("create", Some(b"new".as_slice())),
    ] {
        // Assemble a real interrupted prefix with three physical publications.
        f.authority
            .conn
            .execute("DELETE FROM file_transaction_paths", [])
            .unwrap();
        f.authority
            .conn
            .execute("DELETE FROM file_transactions", [])
            .unwrap();
        stages.push(f.interrupt(scope, bytes));
    }
    f.authority
        .conn
        .execute(
            "UPDATE file_transactions SET stages=?1,attempted=3 WHERE id='crash'",
            [serde_json::to_string(&stages).unwrap()],
        )
        .unwrap();
    let mut f = f.restart();
    assert_eq!(file_identity(&f.root.join("replace")).unwrap(), replace);
    assert_eq!(file_identity(&f.root.join("delete")).unwrap(), delete);
    assert!(!f.root.join("create").exists());
    let outcome: String = f
        .authority
        .conn
        .query_row(
            "SELECT outcome FROM file_transactions WHERE id='crash'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&outcome).unwrap()["restored"],
        json!(["create", "delete", "replace"])
    );
    assert!(
        f.call(json!({"op":"recover-transactions","epoch":2}))["transactions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    f.finish();
}
