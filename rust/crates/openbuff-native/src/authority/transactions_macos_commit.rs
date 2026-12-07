//! The ordinary commit RPC keeps its intent/outcome protocol while sharing the
//! macOS transaction descriptor, exact-basis and metadata publication rules.
use super::*;

impl Authority {
    pub(in super::super) fn commit(&mut self, request: &Value) -> R<Value> {
        let (seq, record, ticket, scope, content, basis, after) = self.begin_commit(request)?;
        // Probe through no-follow descriptors, including all ancestors.
        let observed = file_identity(&self.resolve(&scope)?)?.map(|id| id.hash);
        if observed != basis {
            self.journal(
                record.epoch,
                Some(&ticket),
                "conflict",
                Some(&scope),
                basis.as_deref(),
                Some(&after),
                observed.as_deref(),
                Some("the file differs from the captured basis; nothing was written"),
                Some(seq),
            )?;
            return Err(Refusal::new(
                "basis-conflict",
                "the file changed since the basis was captured",
            )
            .with(json!({"basis":basis,"observed":observed,"intentSeq":seq})));
        }
        if let Err(error) =
            self.macos_write_atomic(&scope, &content, seq, basis.as_deref(), request, &ticket)
        {
            if error.code == "write-unconfirmed" {
                return Err(error);
            }
            self.journal(
                record.epoch,
                Some(&ticket),
                "failed",
                Some(&scope),
                basis.as_deref(),
                Some(&after),
                observed.as_deref(),
                Some(&error.message),
                Some(seq),
            )?;
            return Err(error);
        }
        let outcome = self.journal(
            record.epoch,
            Some(&ticket),
            "committed",
            Some(&scope),
            basis.as_deref(),
            Some(&after),
            Some(&after),
            None,
            Some(seq),
        )?;
        Ok(
            json!({"seq":outcome,"intentSeq":seq,"scope":scope,"afterHash":after,"epoch":record.epoch}),
        )
    }

    fn macos_write_atomic(
        &self,
        scope: &str,
        content: &[u8],
        seq: i64,
        basis: Option<&str>,
        request: &Value,
        ticket: &str,
    ) -> R<()> {
        let (directory, target) = self.transaction_parent(scope, basis.is_none())?;
        let before = file_identity(&target)?;
        if before.as_ref().map(|id| id.hash.as_str()) != basis {
            return Err(Refusal::new(
                "basis-conflict",
                "basis changed while opening the parent",
            ));
        }
        let (named, ancestors) = macos::parent(self, scope, false)?;
        if directory_identity(&named)? != directory_identity(&directory)? {
            return Err(Refusal::new(
                "parent-changed",
                "parent changed during capture",
            ));
        }
        let mut stage = Stage {
            scope: scope.to_owned(),
            parent: directory_identity(&directory)?,
            tag: format!(".openbuff-txn-{}", random_hex(16)?),
            before,
            after: None,
            mac_ancestors: Some(ancestors),
        };
        let temporary = anchored(&directory).join(&stage.tag);
        let mut file = txfs::create(&temporary)?;
        let result = (|| {
            file.write_all(content)?;
            let mode = stage.before.as_ref().map_or(0o644, |id| id.mode);
            if let Some(expected) = &stage.before {
                let source = txfs::read(&target)?;
                macos::preserve(&source, &file, expected, mode)?;
            } else {
                file.set_permissions(fs::Permissions::from_mode(mode))?;
            }
            file.sync_all()?;
            stage.after = Some(macos::identity(&file)?);
            if stage.after.as_ref().map(|id| id.hash.as_str())
                != Some(sha256_label(content).as_str())
            {
                return Err(Refusal::new(
                    "basis-conflict",
                    "prepared content differs from the requested postimage",
                ));
            }
            self.check_lease(ticket, scope, int_field(request, "generation")?)?;
            self.revalidate_held_stage(&stage, &directory)?;
            if file_identity(&temporary)? != stage.after {
                return Err(Refusal::new(
                    "basis-conflict",
                    "temporary was replaced before publication",
                ));
            }
            let publication = if stage.before.is_none() {
                rename_no_replace(&temporary, &target)
            } else {
                txfs::rename(&temporary, &target).map_err(Refusal::from)
            };
            if let Err(error) = publication {
                if stage.before.is_none() {
                    let observed = file_identity(&target)?.map(|id| id.hash);
                    if observed.is_some() {
                        return Err(Refusal::new(
                            "basis-conflict",
                            "the path was created during the write",
                        )
                        .with(json!({"basis":null,"observed":observed,"intentSeq":seq})));
                    }
                }
                return Err(error);
            }
            let confirm = (|| {
                directory.sync_all()?;
                let (_parent, target) = self.stage_parent(&stage)?;
                if file_identity(&target)? != stage.after {
                    return Err(Refusal::new(
                        "basis-conflict",
                        "published identity changed before confirmation",
                    ));
                }
                Ok(())
            })();
            confirm.map_err(|error: Refusal| {
                Refusal::new("write-unconfirmed", error.message).with(json!({"intentSeq":seq}))
            })
        })();
        // Even on metadata-copy failure, only unlink the inode created above.
        let _ = macos::remove_created(&temporary, &file);
        result
    }
}
