; TV-04 / TV-21 Bounded Repeat-Confirmation & Budget Monotonicity Check (Z3 SMT-LIB2)
(set-logic QF_LIA)

(declare-const required_repeats Int)
(declare-const max_repeats_cap Int)
(declare-const observed_passes Int)
(declare-const observed_failures Int)

; Policy: winner is promotable iff required_repeats >= 1, required_repeats <= max_repeats_cap,
; observed_passes >= required_repeats, and observed_failures = 0.
(define-fun promotable ((req Int) (cap Int) (passes Int) (fails Int)) Bool
  (and (>= req 1)
       (<= req cap)
       (>= passes req)
       (= fails 0)))

; Proof 1 (expect UNSAT): A flaky winner (observed_failures > 0) or capped-out requirement
; (required_repeats > max_repeats_cap) can NEVER be promoted.
(push)
(assert (promotable required_repeats max_repeats_cap observed_passes observed_failures))
(assert (or (> observed_failures 0)
            (> required_repeats max_repeats_cap)
            (< observed_passes required_repeats)))
(check-sat)
(pop)

; Proof 2 (expect SAT): Planted-negative counterexample when a buggy policy ignores failures.
(push)
(assert (>= required_repeats 2))
(assert (<= required_repeats max_repeats_cap))
(assert (>= observed_passes required_repeats))
(assert (> observed_failures 0))
(check-sat)
(pop)
