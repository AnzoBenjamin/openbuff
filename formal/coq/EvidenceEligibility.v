(* TV-21 Kernel-Checked Evidence Eligibility Formalization (Coq / Rocq 9.x) *)

Inductive ExecutionStatus : Type :=
  | ExecCompleted
  | ExecFailed
  | ExecPartial
  | ExecSkipped
  | ExecUnavailable
  | ExecCancelled.

Inductive Freshness : Type :=
  | Fresh
  | Stale.

Inductive Qualification : Type :=
  | QualifiedNative
  | UnqualifiedLocal.

Inductive ClaimEligibility : Type :=
  | Admissible
  | Ineligible.

Definition decide_eligibility
  (status : ExecutionStatus)
  (freshness : Freshness)
  (qual : Qualification)
  (parser_complete : bool)
  (cleanup_confirmed : bool)
  : ClaimEligibility :=
  match status, freshness, qual, parser_complete, cleanup_confirmed with
  | ExecCompleted, Fresh, QualifiedNative, true, true => Admissible
  | _, _, _, _, _ => Ineligible
  end.

Theorem skipped_never_eligible :
  forall f q p c, decide_eligibility ExecSkipped f q p c = Ineligible.
Proof.
  intros f q p c. reflexivity.
Qed.

Theorem stale_never_eligible :
  forall s q p c, decide_eligibility s Stale q p c = Ineligible.
Proof.
  intros s q p c. destruct s; reflexivity.
Qed.

Theorem unqualified_never_eligible :
  forall s f p c, decide_eligibility s f UnqualifiedLocal p c = Ineligible.
Proof.
  intros s f p c. destruct s, f; reflexivity.
Qed.

Theorem unconfirmed_cleanup_never_eligible :
  forall s f q p, decide_eligibility s f q p false = Ineligible.
Proof.
  intros s f q p. destruct s, f, q, p; reflexivity.
Qed.

Theorem eligible_implies_all_preconditions :
  forall s f q p c,
    decide_eligibility s f q p c = Admissible ->
    s = ExecCompleted /\ f = Fresh /\ q = QualifiedNative /\ p = true /\ c = true.
Proof.
  intros s f q p c H.
  destruct s, f, q, p, c; simpl in H; try discriminate H.
  repeat split; reflexivity.
Qed.

Print Assumptions eligible_implies_all_preconditions.
