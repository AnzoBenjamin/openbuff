use super::*;
use crate::authority::{hex_encode, sha256_label};
use std::fs;
use std::net::Shutdown;
use std::os::unix::fs::MetadataExt;

fn receive(reader: &mut BufReader<UnixStream>) -> Value {
    serde_json::from_slice(&read_line(reader).unwrap().unwrap().unwrap()).unwrap()
}

#[test]
fn publication_check_socket_binds_authorization_and_holds_authority_until_terminal_result() {
    // Empty authorization exercises silence; partial JSON exercises a stalled
    // line; ordinary ops must be consumed as invalid authorization, not dispatched.
    for authorization in [
        Some(
            json!({"op":"authorize-publication","transactionId":"wire","authorized":true})
                .to_string(),
        ),
        Some(
            json!({"op":"authorize-publication","transactionId":"wire","authorized":false})
                .to_string(),
        ),
        Some(
            json!({"op":"authorize-publication","transactionId":"other","authorized":true})
                .to_string(),
        ),
        Some(json!({"op":"status"}).to_string()),
        Some("not-json".into()),
        Some("x".repeat(MAX_AUTHORIZATION_BYTES + 1)),
        Some(String::new()),
        Some("{\"op\":".into()),
        None,
    ] {
        let success = authorization
            .as_ref()
            .is_some_and(|s| s.contains("true") && s.contains("wire"));
        let base = std::env::temp_dir().join(format!(
            "ob-check-wire-{}",
            crate::authority::random_hex(8).unwrap()
        ));
        let root = base.join("repo");
        let state = base.join("state");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("file"), b"before").unwrap();
        let before = fs::metadata(root.join("file")).unwrap();
        let mut authority = Authority::open(&root, &state, system_clock()).unwrap();
        let mut session = Session::default();
        let mut call = |request| {
            let result = authority.handle(&mut session, &request);
            assert_eq!(result["ok"], true, "{result}");
            result
        };
        call(json!({"op":"hello","protocol":1}));
        call(json!({"op":"quiesce"}));
        let epoch = call(json!({"op":"activate","expectedEpoch":1,"legacy":{"unresolvedTransactions":0,"childState":0}}))["epoch"].clone();
        let ticket = call(json!({"op":"register","sessionId":"s","runId":"r","turnId":"t","taskId":"k","actionId":"a","attemptId":"wire"}))["ticket"].clone();
        let generation = call(json!({"op":"lease-acquire","epoch":epoch,"ticket":ticket,"scope":"file","ttlMs":10000}))["generation"].clone();
        let authority = Arc::new(Mutex::new(authority));
        let shared = Arc::clone(&authority);
        let (server, mut client) = UnixStream::pair().unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut reader = BufReader::new(client.try_clone().unwrap());
        let worker = std::thread::spawn(move || {
            let deadline = ChallengeDeadline::default();
            let arm = deadline.clone();
            serve(
                DeadlineStream {
                    stream: server.try_clone().unwrap(),
                    deadline: deadline.clone(),
                },
                DeadlineStream {
                    stream: server,
                    deadline: deadline.clone(),
                },
                shared,
                || Ok(()),
                deadline,
                move |enabled| {
                    if enabled {
                        *arm.0.lock().unwrap() = Some(Instant::now() + Duration::from_millis(100));
                    }
                    Ok(())
                },
            );
        });
        writeln!(client, "{}", json!({"op":"hello","protocol":1})).unwrap();
        assert_eq!(receive(&mut reader)["ok"], true);
        // Invalid shape receives a terminal refusal before any challenge.
        writeln!(client, "{}", json!({"op":"commit-transaction-with-publication-check","transactionId":"bad","changes":[]})).unwrap();
        assert_eq!(receive(&mut reader)["error"], "bad-transaction");
        writeln!(
            client,
            "{}",
            json!({
                "op":"commit-transaction-with-publication-check","epoch":epoch,"ticket":ticket,
                "transactionId":"wire","changes":[{"scope":"file","generation":generation,
                "basis":sha256_label(b"before"),"contentHex":hex_encode(b"after"),
                "expectedIdentity":{"dev":before.dev().to_string(),"ino":before.ino().to_string()}}]
            })
        )
        .unwrap();
        assert_eq!(
            receive(&mut reader),
            json!({"ok":true,"publicationCheck":{"transactionId":"wire"}})
        );
        assert!(
            authority.try_lock().is_err(),
            "authority mutex must span the challenge"
        );
        assert_eq!(fs::read(root.join("file")).unwrap(), b"before");
        let connection = rusqlite::Connection::open(state.join("authority.db")).unwrap();
        let state_before: (String, i64) = connection
            .query_row(
                "SELECT phase,attempted FROM file_transactions WHERE id='wire'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(state_before, ("preparing".into(), 0));
        if let Some(line) = &authorization {
            if line.is_empty() || line == "{\"op\":" {
                client.write_all(line.as_bytes()).unwrap();
            } else {
                writeln!(client, "{line}").unwrap();
            }
        } else {
            client.shutdown(Shutdown::Write).unwrap();
        }
        let terminal = receive(&mut reader);
        if success {
            assert_eq!(terminal["status"], "committed", "{terminal}");
        } else {
            assert_eq!(terminal["error"], "publication-check-refused", "{terminal}");
        }
        drop(reader);
        drop(client);
        worker.join().unwrap();
        let state_after: (String, i64) = connection
            .query_row(
                "SELECT phase,attempted FROM file_transactions WHERE id='wire'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            state_after,
            (
                if success { "committed" } else { "aborted" }.into(),
                i64::from(success)
            )
        );
        assert_eq!(
            fs::read(root.join("file")).unwrap(),
            if success {
                b"after".as_slice()
            } else {
                b"before".as_slice()
            }
        );
        assert!(fs::read_dir(&root).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".openbuff-txn-")));
        drop(connection);
        drop(authority);
        fs::remove_dir_all(base).unwrap();
    }
}
