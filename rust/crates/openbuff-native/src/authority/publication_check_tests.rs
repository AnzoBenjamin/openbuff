use super::*;

fn request(h: &mut Harness, id: &str) -> Value {
    let epoch = h.activate();
    let ticket = h.ticket("checkpoint");
    fs::write(h.root.join("file"), b"before").unwrap();
    let generation = h.lease(&ticket, "file", epoch)["generation"].clone();
    let identity = fs::metadata(h.root.join("file")).unwrap();
    json!({
        "op": "commit-transaction-with-publication-check", "epoch": epoch,
        "ticket": ticket, "transactionId": id, "changes": [{
            "scope": "file", "generation": generation, "basis": sha256_label(b"before"),
            "contentHex": hex_encode(b"after"), "expectedIdentity": {
                "dev": identity.dev().to_string(), "ino": identity.ino().to_string(),
            },
        }],
    })
}

fn grouped_request(h: &mut Harness, id: &str, count: usize) -> Value {
    let epoch = h.activate();
    let ticket = h.ticket("checkpoint-group");
    let changes: Vec<Value> = (0..count)
        .map(|index| {
            let scope = format!("file-{index}");
            let before = format!("before-{index}").into_bytes();
            let after = format!("after-{index}").into_bytes();
            fs::write(h.root.join(&scope), &before).unwrap();
            let generation = h.lease(&ticket, &scope, epoch)["generation"].clone();
            let identity = fs::metadata(h.root.join(&scope)).unwrap();
            json!({
                "scope": scope,
                "generation": generation,
                "basis": sha256_label(&before),
                "contentHex": hex_encode(&after),
                "expectedIdentity": {
                    "dev": identity.dev().to_string(),
                    "ino": identity.ino().to_string(),
                },
            })
        })
        .collect();
    json!({
        "op": "commit-transaction-with-publication-check",
        "epoch": epoch,
        "ticket": ticket,
        "transactionId": id,
        "changes": changes,
    })
}

fn staging(root: &Path) -> Vec<PathBuf> {
    fs::read_dir(root)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".openbuff-txn-")
        })
        .collect()
}

fn phase(state: &Path, id: &str) -> (String, i64) {
    Connection::open(state.join("authority.db"))
        .unwrap()
        .query_row(
            "SELECT phase, attempted FROM file_transactions WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
}

#[test]
fn publication_check_runs_after_durable_staging_before_any_target_effect() {
    let mut h = Harness::new("checkpoint-success");
    let request = request(&mut h, "success");
    let before = transactions::file_identity(&h.root.join("file")).unwrap();
    let metadata = fs::metadata(h.root.join("file")).unwrap();
    let generation = (
        metadata.nlink(),
        metadata.ctime(),
        metadata.ctime_nsec(),
        metadata.mtime(),
        metadata.mtime_nsec(),
    );
    assert_eq!(metadata.nlink(), 1);
    let root = h.root.clone();
    let state = h.state.clone();
    let mut calls = 0;
    let result = h
        .authority
        .handle_with_publication_check(&mut h.session, &request, &mut || {
            calls += 1;
            assert_eq!(phase(&state, "success"), ("preparing".into(), 0));
            assert_eq!(
                transactions::file_identity(&root.join("file")).unwrap(),
                before
            );
            let metadata = fs::metadata(root.join("file")).unwrap();
            assert_eq!(
                (
                    metadata.nlink(),
                    metadata.ctime(),
                    metadata.ctime_nsec(),
                    metadata.mtime(),
                    metadata.mtime_nsec()
                ),
                generation
            );
            let stages = staging(&root);
            assert_eq!(
                stages.len(),
                1,
                "the original must not be hard-linked before authorization"
            );
            assert_eq!(fs::read(&stages[0]).unwrap(), b"after");
            Ok(())
        });
    assert_eq!(calls, 1);
    assert_eq!(result["status"], "committed", "{result}");
    assert!(result.get("publicationCheckReplayed").is_none());
    assert_eq!(phase(&h.state, "success"), ("committed".into(), 1));
    assert_eq!(fs::read(h.root.join("file")).unwrap(), b"after");
    assert!(staging(&h.root).is_empty());
    // A terminal retry never asks again or republishes over later external edits.
    fs::write(h.root.join("file"), b"later").unwrap();
    let retry = h
        .authority
        .handle_with_publication_check(&mut h.session, &request, &mut || panic!("terminal retry"));
    assert_eq!(retry["publicationCheckReplayed"], true);
    assert_eq!(retry["transactionId"], request["transactionId"]);
    let mut expected = result;
    expected["publicationCheckReplayed"] = json!(true);
    assert_eq!(retry, expected);
    let stored: String = h
        .authority
        .conn
        .query_row(
            "SELECT outcome FROM file_transactions WHERE id='success'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(serde_json::from_str::<Value>(&stored)
        .unwrap()
        .get("publicationCheckReplayed")
        .is_none());
    assert_eq!(fs::read(h.root.join("file")).unwrap(), b"later");
}

#[test]
fn publication_check_refusal_aborts_cleans_and_cannot_be_replayed_or_reminted() {
    let mut h = Harness::new("checkpoint-refusal");
    let request = request(&mut h, "refused");
    let before = transactions::file_identity(&h.root.join("file")).unwrap();
    let reply = h
        .authority
        .handle_with_publication_check(&mut h.session, &request, &mut || {
            Err(Refusal::new(
                "client-observation-stale",
                "Git state changed",
            ))
        });
    assert_eq!(error(&reply), "client-observation-stale");
    assert_eq!(phase(&h.state, "refused"), ("aborted".into(), 0));
    assert_eq!(
        transactions::file_identity(&h.root.join("file")).unwrap(),
        before
    );
    assert!(staging(&h.root).is_empty());
    assert!(h.authority.recover_file_transactions().unwrap().is_empty());
    let retry = h
        .authority
        .handle_with_publication_check(&mut h.session, &request, &mut || panic!("aborted retry"));
    assert_eq!(retry["status"], "aborted");
    assert_eq!(retry["publicationCheckReplayed"], true);
    let mut changed = request.clone();
    changed["changes"][0]["expectedIdentity"]["ino"] = json!("999999");
    let reply = h
        .authority
        .handle_with_publication_check(&mut h.session, &changed, &mut || {
            panic!("changed identity")
        });
    assert_eq!(error(&reply), "transaction-identity-conflict");
    let mut ordinary = request;
    ordinary["op"] = json!("commit-transaction");
    assert_eq!(error(&h.call(ordinary)), "transaction-identity-conflict");
}

#[test]
fn publication_check_does_not_adopt_an_ordinary_transaction_receipt() {
    let mut h = Harness::new("checkpoint-fingerprint");
    let request = request(&mut h, "ordinary");
    let mut ordinary = request.clone();
    ordinary["op"] = json!("commit-transaction-with-identity");
    let ordinary = h.call(ordinary);
    assert_eq!(ordinary["status"], "committed");
    assert!(ordinary.get("publicationCheckReplayed").is_none());
    let reply = h
        .authority
        .handle_with_publication_check(&mut h.session, &request, &mut || {
            panic!("fingerprint conflict")
        });
    assert_eq!(error(&reply), "transaction-identity-conflict");
    assert!(reply.get("publicationCheckReplayed").is_none());
}

#[test]
fn publication_check_rechecks_external_identity_and_lease_after_callback() {
    for replace_file in [true, false] {
        let mut h = Harness::new("checkpoint-external");
        let request = request(&mut h, "external");
        let root = h.root.clone();
        let now = Arc::clone(&h.now);
        let reply =
            h.authority
                .handle_with_publication_check(&mut h.session, &request, &mut || {
                    if replace_file {
                        fs::rename(root.join("file"), root.join("retained")).unwrap();
                        fs::write(root.join("file"), b"before").unwrap();
                    } else {
                        now.fetch_add(20_000, Ordering::SeqCst);
                    }
                    Ok(())
                });
        assert_eq!(reply["status"], "aborted", "{reply}");
        assert_eq!(
            reply["reason"],
            if replace_file {
                "basis-conflict"
            } else {
                "lease-expired"
            }
        );
        assert_eq!(phase(&h.state, "external"), ("aborted".into(), 0));
        assert_eq!(fs::read(h.root.join("file")).unwrap(), b"before");
        assert!(staging(&h.root).is_empty());
    }
}

#[test]
fn publication_check_requires_explicit_callback_transport_and_narrow_shape() {
    let mut h = Harness::new("checkpoint-admission");
    let request = request(&mut h, "admission");
    assert_eq!(error(&h.call(request.clone())), "unknown-op");
    let mut invalid = Vec::new();
    for (key, value) in [
        ("basis", Value::Null),
        ("contentHex", Value::Null),
        ("expectedIdentity", Value::Null),
        ("securityFrom", json!("file")),
    ] {
        let mut bad = request.clone();
        bad["changes"][0][key] = value;
        invalid.push(bad);
    }
    let mut no_identity = request.clone();
    no_identity["changes"][0]
        .as_object_mut()
        .unwrap()
        .remove("expectedIdentity");
    invalid.push(no_identity);
    let mut group = request.clone();
    group["changes"] = json!([request["changes"][0], request["changes"][0]]);
    invalid.push(group);
    let mut wrong_op = request.clone();
    wrong_op["op"] = json!("commit-transaction");
    invalid.push(wrong_op);
    for bad in invalid {
        let reply = h
            .authority
            .handle_with_publication_check(&mut h.session, &bad, &mut || panic!("invalid shape"));
        assert_eq!(reply["ok"], false, "{reply}");
    }
    for (key, value, expected) in [
        ("epoch", json!(1), "stale-epoch"),
        ("ticket", json!("unknown"), "unknown-ticket"),
    ] {
        let mut bad = request.clone();
        bad[key] = value;
        let reply = h
            .authority
            .handle_with_publication_check(&mut h.session, &bad, &mut || {
                panic!("invalid authority")
            });
        assert_eq!(error(&reply), expected);
    }
    h.session = Session::default();
    let reply = h
        .authority
        .handle_with_publication_check(&mut h.session, &request, &mut || panic!("hello missing"));
    assert_eq!(error(&reply), "hello-required");
    let count: i64 = h
        .authority
        .conn
        .query_row("SELECT COUNT(*) FROM file_transactions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
    assert!(staging(&h.root).is_empty());
}

#[cfg(target_os = "linux")]
#[test]
fn publication_check_publishes_sixteen_replacements_after_one_complete_checkpoint() {
    let mut h = Harness::new("checkpoint-group-success");
    let request = grouped_request(&mut h, "group-success", 16);
    let root = h.root.clone();
    let state = h.state.clone();
    let mut calls = 0;
    let result = h.authority.handle_with_publication_check(
        &mut h.session,
        &request,
        &mut || {
            calls += 1;
            assert_eq!(phase(&state, "group-success"), ("preparing".into(), 0));
            for index in 0..16 {
                assert_eq!(
                    fs::read(root.join(format!("file-{index}"))).unwrap(),
                    format!("before-{index}").into_bytes()
                );
            }
            let stages = staging(&root);
            assert_eq!(stages.len(), 16);
            let mut staged: Vec<Vec<u8>> = stages
                .iter()
                .map(|path| fs::read(path).unwrap())
                .collect();
            staged.sort();
            let mut expected: Vec<Vec<u8>> = (0..16)
                .map(|index| format!("after-{index}").into_bytes())
                .collect();
            expected.sort();
            assert_eq!(staged, expected);
            Ok(())
        },
    );
    assert_eq!(calls, 1);
    assert_eq!(result["status"], "committed", "{result}");
    assert_eq!(phase(&h.state, "group-success"), ("committed".into(), 16));
    assert_eq!(result["postImages"].as_array().unwrap().len(), 16);
    for (index, postimage) in result["postImages"].as_array().unwrap().iter().enumerate() {
        let scope = format!("file-{index}");
        assert_eq!(postimage["scope"], scope);
        let identity = fs::metadata(h.root.join(&scope)).unwrap();
        assert_eq!(postimage["identity"]["dev"], identity.dev().to_string());
        assert_eq!(postimage["identity"]["ino"], identity.ino().to_string());
        assert_eq!(
            fs::read(h.root.join(scope)).unwrap(),
            format!("after-{index}").into_bytes()
        );
    }
    assert!(staging(&h.root).is_empty());
}

#[cfg(target_os = "linux")]
#[test]
fn publication_check_refuses_groups_over_the_limit_before_staging() {
    let mut h = Harness::new("checkpoint-group-limit");
    let request = grouped_request(&mut h, "group-too-large", 17);
    let reply = h.authority.handle_with_publication_check(
        &mut h.session,
        &request,
        &mut || panic!("oversized group must not reach its checkpoint"),
    );
    assert_eq!(error(&reply), "bad-transaction");
    assert!(staging(&h.root).is_empty());
    let count: i64 = h
        .authority
        .conn
        .query_row("SELECT COUNT(*) FROM file_transactions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
    for index in 0..17 {
        assert_eq!(
            fs::read(h.root.join(format!("file-{index}"))).unwrap(),
            format!("before-{index}").into_bytes()
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn publication_check_rejects_invalid_or_duplicate_group_members_without_effects() {
    let mut h = Harness::new("checkpoint-group-invalid");
    let request = grouped_request(&mut h, "group-invalid", 2);
    let mut invalid_groups = Vec::new();
    for field in ["basis", "contentHex", "expectedIdentity", "securityFrom"] {
        let mut invalid = request.clone();
        match field {
            "expectedIdentity" => {
                invalid["changes"][1]
                    .as_object_mut()
                    .unwrap()
                    .remove(field);
            }
            "securityFrom" => invalid["changes"][1][field] = Value::Null,
            _ => invalid["changes"][1][field] = Value::Null,
        }
        invalid_groups.push(invalid);
    }
    let mut duplicate_scope = request.clone();
    duplicate_scope["changes"][1]["scope"] = duplicate_scope["changes"][0]["scope"].clone();
    invalid_groups.push(duplicate_scope);
    for invalid in invalid_groups {
        let reply = h.authority.handle_with_publication_check(
            &mut h.session,
            &invalid,
            &mut || panic!("invalid member must not reach checkpoint"),
        );
        assert_eq!(error(&reply), "bad-transaction", "{reply}");
    }
    assert!(staging(&h.root).is_empty());
    assert_eq!(fs::read(h.root.join("file-0")).unwrap(), b"before-0");
    assert_eq!(fs::read(h.root.join("file-1")).unwrap(), b"before-1");
}

#[cfg(target_os = "linux")]
#[test]
fn publication_check_rejects_a_stale_group_member_before_any_staging() {
    let mut h = Harness::new("checkpoint-group-stale");
    let request = grouped_request(&mut h, "group-stale", 2);
    fs::write(h.root.join("file-1"), b"changed before admission").unwrap();
    let reply = h.authority.handle_with_publication_check(
        &mut h.session,
        &request,
        &mut || panic!("stale member must not reach checkpoint"),
    );
    assert_eq!(error(&reply), "basis-conflict");
    assert_eq!(fs::read(h.root.join("file-0")).unwrap(), b"before-0");
    assert_eq!(
        fs::read(h.root.join("file-1")).unwrap(),
        b"changed before admission"
    );
    assert!(staging(&h.root).is_empty());
    let count: i64 = h
        .authority
        .conn
        .query_row("SELECT COUNT(*) FROM file_transactions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

#[cfg(target_os = "linux")]
#[test]
fn publication_check_denial_aborts_the_whole_group_without_target_effects() {
    let mut h = Harness::new("checkpoint-group-denied");
    let request = grouped_request(&mut h, "group-denied", 2);
    let before: Vec<_> = (0..2)
        .map(|index| transactions::file_identity(&h.root.join(format!("file-{index}"))).unwrap())
        .collect();
    let root = h.root.clone();
    let mut calls = 0;
    let reply = h.authority.handle_with_publication_check(
        &mut h.session,
        &request,
        &mut || {
            calls += 1;
            assert_eq!(staging(&root).len(), 2);
            Err(Refusal::new("client-observation-stale", "group basis changed"))
        },
    );
    assert_eq!(calls, 1);
    assert_eq!(error(&reply), "client-observation-stale");
    assert_eq!(phase(&h.state, "group-denied"), ("aborted".into(), 0));
    for (index, expected) in before.iter().enumerate() {
        assert_eq!(
            transactions::file_identity(&h.root.join(format!("file-{index}"))).unwrap(),
            *expected
        );
    }
    assert!(staging(&h.root).is_empty());
}

#[cfg(target_os = "linux")]
#[test]
fn publication_check_group_rollback_preserves_a_foreign_target() {
    let mut h = Harness::new("checkpoint-group-rollback");
    let request = grouped_request(&mut h, "group-rollback", 2);
    let first_before = transactions::file_identity(&h.root.join("file-0")).unwrap();
    let root = h.root.clone();
    let result = h.authority.handle_with_publication_check(
        &mut h.session,
        &request,
        &mut || {
            fs::write(root.join("file-1"), b"foreign concurrent write").unwrap();
            Ok(())
        },
    );
    assert_eq!(result["status"], "rolled-back", "{result}");
    assert_eq!(
        transactions::file_identity(&h.root.join("file-0")).unwrap(),
        first_before
    );
    assert_eq!(
        fs::read(h.root.join("file-1")).unwrap(),
        b"foreign concurrent write"
    );
    assert_eq!(result["reason"], "basis-conflict");
    assert_eq!(result["scope"], "file-1");
}

#[cfg(not(target_os = "linux"))]
#[test]
fn publication_check_keeps_the_non_linux_single_file_limit() {
    let mut h = Harness::new("checkpoint-nonlinux-limit");
    let request = grouped_request(&mut h, "group-refused", 2);
    let reply = h.authority.handle_with_publication_check(
        &mut h.session,
        &request,
        &mut || panic!("non-Linux group must not reach checkpoint"),
    );
    assert_eq!(error(&reply), "bad-transaction");
    assert!(staging(&h.root).is_empty());
}
