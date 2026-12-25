---- MODULE CandidatePublication ----
EXTENDS Naturals

VARIABLES worktreeGen, approvalGen, approvalValid, revoked, publishedCount, publishedGen

vars == <<worktreeGen, approvalGen, approvalValid, revoked, publishedCount, publishedGen>>

Init ==
  /\ worktreeGen = 1
  /\ approvalGen = 0
  /\ approvalValid = FALSE
  /\ revoked = FALSE
  /\ publishedCount = 0
  /\ publishedGen = 0

RequestApproval ==
  /\ ~approvalValid
  /\ publishedCount = 0
  /\ approvalValid' = TRUE
  /\ approvalGen' = worktreeGen
  /\ revoked' = FALSE
  /\ UNCHANGED <<worktreeGen, publishedCount, publishedGen>>

WorktreeMutates ==
  /\ worktreeGen < 3
  /\ worktreeGen' = worktreeGen + 1
  /\ UNCHANGED <<approvalGen, approvalValid, revoked, publishedCount, publishedGen>>

RevokeApproval ==
  /\ approvalValid
  /\ ~revoked
  /\ publishedCount = 0
  /\ revoked' = TRUE
  /\ UNCHANGED <<worktreeGen, approvalGen, approvalValid, publishedCount, publishedGen>>

PublishSafe ==
  /\ approvalValid
  /\ ~revoked
  /\ approvalGen = worktreeGen
  /\ publishedCount = 0
  /\ publishedCount' = 1
  /\ publishedGen' = worktreeGen
  /\ UNCHANGED <<worktreeGen, approvalGen, approvalValid, revoked>>

\* Planted-negative transition: omits the worktree generation check.
PublishStaleBug ==
  /\ approvalValid
  /\ ~revoked
  /\ publishedCount = 0
  /\ publishedCount' = 1
  /\ publishedGen' = worktreeGen
  /\ UNCHANGED <<worktreeGen, approvalGen, approvalValid, revoked>>

Stutter == UNCHANGED vars

NextSafe ==
  \/ RequestApproval
  \/ WorktreeMutates
  \/ RevokeApproval
  \/ PublishSafe
  \/ Stutter

NextBuggy ==
  \/ RequestApproval
  \/ WorktreeMutates
  \/ RevokeApproval
  \/ PublishStaleBug
  \/ Stutter

TypeOK ==
  /\ worktreeGen \in 1..3
  /\ approvalGen \in 0..3
  /\ approvalValid \in BOOLEAN
  /\ revoked \in BOOLEAN
  /\ publishedCount \in 0..1
  /\ publishedGen \in 0..3

NoStaleOrUnapprovedPublish ==
  publishedCount > 0 => (approvalValid /\ ~revoked /\ approvalGen = publishedGen)

AtMostOncePublish ==
  publishedCount <= 1

====
