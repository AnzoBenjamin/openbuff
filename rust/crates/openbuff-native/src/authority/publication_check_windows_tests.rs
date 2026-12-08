use super::*;

#[test]
fn windows_publication_checkpoint_stages_without_touching_target_and_refusal_is_terminal() {
    mutation_security_available();
    for authorized in [true, false] {
        let mut h = Harness::new();
        fs::write(h.root.join("file"), b"before").unwrap();
        let before = h.observed("file").unwrap();
        let mut change = h.change("file", Some(b"before"), Some(b"after"));
        change["expectedIdentity"] = json!({
            "dev": before.identity.volume.to_string(),
            "ino": u128::from_le_bytes(before.identity.file_id).to_string(),
        });
        let mut request = h.request("checkpoint", vec![change]);
        request["op"] = json!("commit-transaction-with-publication-check");
        assert_eq!(h.call(request.clone())["error"], "unknown-op");
        let root = h.root.clone();
        let state = h.state.clone();
        let mut called = false;
        let reply = h.authority.as_mut().unwrap().handle_with_publication_check(
            &mut h.session,
            &request,
            &mut || {
                called = true;
                assert_eq!(
                    HeldParent::open(&root, "file", false)?.image()?,
                    Some(before.clone())
                );
                let connection = Connection::open(state.join("authority.db")).unwrap();
                let (phase, attempted, stages): (String, i64, String) = connection.query_row(
                "SELECT phase,attempted,stages FROM file_transactions WHERE id='checkpoint'", [],
                |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
            ).unwrap();
                assert_eq!((phase.as_str(), attempted), ("preparing", 0));
                let stages: Vec<WindowsStage> = serde_json::from_str(&stages).unwrap();
                assert_eq!(stages.len(), 1);
                let parent = HeldParent::open(&root, "file", false)?;
                let staging = parent.staging(&stages[0])?;
                assert_eq!(open_image(&staging, "after")?.unwrap().0.bytes, b"after");
                assert!(open_image(&staging, "before")?.is_none());
                if authorized {
                    Ok(())
                } else {
                    Err(Refusal::new("client-refused", "stale Git observation"))
                }
            },
        );
        assert!(called);
        assert!(reply.get("publicationCheckReplayed").is_none());
        if authorized {
            assert_eq!(reply["status"], "committed", "{reply}");
            assert_eq!(fs::read(h.root.join("file")).unwrap(), b"after");
        } else {
            assert_eq!(reply["error"], "client-refused", "{reply}");
            assert_eq!(h.outcome("checkpoint")["status"], "aborted");
            assert_eq!(h.observed("file"), Some(before));
        }
        assert!(fs::read_dir(&h.root).unwrap().all(|e| !e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".openbuff-txn-")));
        let retry = h.authority.as_mut().unwrap().handle_with_publication_check(
            &mut h.session,
            &request,
            &mut || panic!("terminal retry"),
        );
        assert_eq!(
            retry["status"],
            if authorized { "committed" } else { "aborted" }
        );
        assert_eq!(retry["publicationCheckReplayed"], true);
        assert_eq!(retry["transactionId"], request["transactionId"]);
        assert!(h
            .outcome("checkpoint")
            .get("publicationCheckReplayed")
            .is_none());
        let mut changed = request.clone();
        changed["changes"][0]["expectedIdentity"]["ino"] = json!("999999");
        let retry = h.authority.as_mut().unwrap().handle_with_publication_check(
            &mut h.session,
            &changed,
            &mut || panic!("identity conflict"),
        );
        assert_eq!(retry["error"], "transaction-identity-conflict");
        request["op"] = json!("commit-transaction");
        assert_eq!(h.call(request)["error"], "transaction-identity-conflict");
    }
}
