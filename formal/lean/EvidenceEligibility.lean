/- TV-21 Kernel-Checked Evidence Eligibility Formalization (Lean 4) -/

inductive ExecutionStatus where
  | completed
  | failed
  | partialStatus
  | skipped
  | unavailableStatus
  | cancelledStatus
  deriving DecidableEq

inductive Freshness where
  | fresh
  | stale
  deriving DecidableEq

inductive Qualification where
  | qualifiedNative
  | unqualifiedLocal
  deriving DecidableEq

inductive ClaimEligibility where
  | admissible
  | ineligible
  deriving DecidableEq

def decideEligibility
    (status : ExecutionStatus)
    (freshness : Freshness)
    (qual : Qualification)
    (parserComplete : Bool)
    (cleanupConfirmed : Bool) : ClaimEligibility :=
  -- Exhaustive, non-overlapping cases keep the decision itself axiom-free.
  match status with
  | .completed => match freshness with
    | .fresh => match qual with
      | .qualifiedNative => match parserComplete with
        | true => match cleanupConfirmed with
          | true => .admissible
          | false => .ineligible
        | false => .ineligible
      | .unqualifiedLocal => .ineligible
    | .stale => .ineligible
  | .failed | .partialStatus | .skipped | .unavailableStatus | .cancelledStatus => .ineligible

-- A safety implication alone would also hold for a policy that always refuses.
theorem completed_is_eligible :
    decideEligibility .completed .fresh .qualifiedNative true true = .admissible := rfl

theorem skipped_never_eligible (f : Freshness) (q : Qualification) (p c : Bool) :
    decideEligibility .skipped f q p c = .ineligible := rfl

theorem stale_never_eligible (s : ExecutionStatus) (q : Qualification) (p c : Bool) :
    decideEligibility s .stale q p c = .ineligible := by
  cases s <;> rfl

theorem eligible_implies_all_preconditions
    (s : ExecutionStatus) (f : Freshness) (q : Qualification) (p c : Bool)
    (h : decideEligibility s f q p c = .admissible) :
    s = .completed ∧ f = .fresh ∧ q = .qualifiedNative ∧ p = true ∧ c = true := by
  -- Reduce the finite decision by computation. Contradictory branches
  -- eliminate an equality between distinct constructors, without simp lemmas.
  cases s <;> cases f <;> cases q <;> cases p <;> cases c <;> cases h
  exact ⟨rfl, rfl, rfl, rfl, rfl⟩

#print axioms eligible_implies_all_preconditions
