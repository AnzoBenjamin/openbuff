module VerificationBoundary

sig Workspace {}

abstract sig File {
  owner: one Workspace
}
sig EditableFile extends File {}
sig ProtectedFile extends File {}

sig Approval {
  workspace: one Workspace,
  revoked: lone Workspace
}

sig Candidate {
  workspace: one Workspace,
  touched: set File,
  approval: lone Approval
}

sig PublishedCandidate extends Candidate {}

pred ApprovedAndLocal[p: Candidate] {
  some p.approval
  p.approval.workspace = p.workspace
  no p.approval.revoked
  all f: p.touched | f.owner = p.workspace
}

fact GuardedPublicationPolicy {
  all p: PublishedCandidate {
    ApprovedAndLocal[p]
    no (p.touched & ProtectedFile)
  }
}

assert SafePublicationHolds {
  all p: PublishedCandidate {
    some p.approval and
    p.approval.workspace = p.workspace and
    no p.approval.revoked and
    no (p.touched & ProtectedFile) and
    p.touched.owner in p.workspace
  }
}

check SafePublicationHolds for 4

// Require a nonempty valid publication, and a counterexample when the
// protected-file check is dropped but all other guards still hold.
pred GuardedPublicationReachable {
  some p: PublishedCandidate | some p.touched
}
run GuardedPublicationReachable for 4

assert MissingProtectionIsUnsafe {
  all p: Candidate | ApprovedAndLocal[p] implies no (p.touched & ProtectedFile)
}
check MissingProtectionIsUnsafe for 4

pred PlantedUnapprovedProtectedTouch {
  some c: Candidate - PublishedCandidate |
    no c.approval and some (c.touched & ProtectedFile)
}

run PlantedUnapprovedProtectedTouch for 4
