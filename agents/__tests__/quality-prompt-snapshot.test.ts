import { describe, expect, test } from 'bun:test'

import { PLACEHOLDER } from '@codebuff/agent-runtime/templates/types'
import { buildBase2TurnContextMessage } from '@codebuff/agent-runtime/util/base2-turn-prompt'
import { mockFileContext, testLogger } from '@codebuff/common/testing/fixtures/agent-runtime'
import { frontendSection } from '@codebuff/common/constants/prompt-sections'

import { createBaseDeep } from '../base2/base-deep'
import { createBase2 } from '../base2/base2'
import { createCodeEditor } from '../editor/editor'
import {
  buildBroadAuditSection,
  decisionCapturePolicySection,
  gateAwarenessSection,
  gitDisciplineSection,
  outputHygieneSection,
  preReviewSelfCheckSection,
  qualitySection,
  securityReviewSection,
  specialistRoutingSection,
} from '../base2/quality-prompt-section'

/**
 * `qualitySection` is byte-frozen: any accidental drift across the three
 * consumers (base2.ts, base-deep.ts, editor.ts) is caught here at test time.
 *
 * `frontendSection` is intentionally NOT byte-frozen — it is the one section
 * allowed to evolve as frontend best practices change (SPEC AC7 / R1.3).
 */
describe('shared craftsmanship prompt sections', () => {
  test('qualitySection is byte-stable (snapshot)', () => {
    expect(qualitySection).toMatchSnapshot()
    // Guard that the byte-frozen craftsmanship section was not polluted by
    // gate-awareness wording (which belongs only in gateAwarenessSection).
    expect(qualitySection).not.toContain('background job')
  })

  test('qualitySection contains the required craftsmanship headings', () => {
    // Guard the semantic content without freezing the exact wording, so a
    // future tightening of prose does not silently drop a required topic.
    expect(qualitySection).toContain('# Code Craftsmanship')
    expect(qualitySection).toContain('**Conventions:**')
    expect(qualitySection).toContain('**Libraries/Frameworks:**')
    expect(qualitySection).toContain('identify the active ecosystem')
    expect(qualitySection).toContain('not a checklist')
    expect(qualitySection).toContain('do not add basename fallbacks')
    expect(qualitySection).toContain('do not probe unrelated ecosystem')
    expect(qualitySection).toContain('**Style & Structure:**')
    expect(qualitySection).toContain('**Simplicity & Minimalism:**')
    expect(qualitySection).toContain('**Code Reuse:**')
    expect(qualitySection).toContain('**Code Hygiene:**')
  })

  test('frontendSection contains the required frontend topics (not byte-frozen)', () => {
    // frontendSection is allowed to evolve; only assert topic coverage.
    expect(frontendSection).toContain('# Frontend Development')
    expect(frontendSection).toContain('Accessibility')
    expect(frontendSection).toContain('Responsive Design')
    expect(frontendSection).toContain('Performance')
  })

  test('preReviewSelfCheckSection contains the required pre-review topics (not byte-frozen)', () => {
    // preReviewSelfCheckSection is advisory rubric guidance that may evolve
    // with the reviewer rubric; assert topic coverage only so future wording
    // changes cannot silently drop a required self-check topic. Unlike
    // qualitySection, this section is intentionally NOT byte-frozen.
    //
    // The reviewer-parity topics ('Security pass', 'Test coverage
    // (blocking)', 'Requirement coverage', 'File attestation') are
    // deliberately NOT re-asserted here: they are owned by
    // review-rubric-parity.test.ts, which pins them as bullet labels tied to
    // the reviewer schema fields they mirror. Duplicating the weaker bare-word
    // form would give the rubric two owners with different strictness.
    expect(preReviewSelfCheckSection).toContain('# Pre-Review Self-Check')
    expect(preReviewSelfCheckSection).toContain('Test quality')
    expect(preReviewSelfCheckSection).toContain('Advisory vs blocking')
    // Pinned to the bullet label: the intro sentence already contains
    // "apiCompatibility", so a bare 'Compatibility' would still pass with the
    // bullet deleted.
    expect(preReviewSelfCheckSection).toContain('**Compatibility:**')
    expect(preReviewSelfCheckSection).toContain('Architecture')
    expect(preReviewSelfCheckSection).toContain('Resource safety')
    expect(preReviewSelfCheckSection).toContain('Hygiene')
  })

  test('buildBroadAuditSection contains broad-audit production-readiness guidance (not byte-frozen)', () => {
    // Broad audit guidance is allowed to evolve; only assert topic coverage.
    const broadAuditSection = buildBroadAuditSection(
      'proceed to implementation or the answer',
    )
    expect(broadAuditSection).toContain('Broad audit / exploration requests')
    expect(broadAuditSection).toContain(
      'assess this codebase for how production ready it is on a feature, security and code level',
    )
    expect(broadAuditSection).toContain('inspect_codebase_structure')
    expect(broadAuditSection).toContain('UI page wiring')
    expect(broadAuditSection).toContain('auth/error/loading states')
    expect(broadAuditSection).toContain('accessibility')
    expect(broadAuditSection).toContain('responsiveness')
    expect(broadAuditSection).toContain(
      'explicitly mark frontend/UI coverage out-of-scope',
    )
    expect(broadAuditSection).toContain('vertical feature slices')
    expect(broadAuditSection).toContain('language/framework capability packet')
    expect(broadAuditSection).toContain('inspect_feature_completeness')
    expect(broadAuditSection).toContain('evaluate_audit_coverage')
    expect(broadAuditSection).toContain('structuralReceipt')
    expect(broadAuditSection).toContain('coverageReceipt')
    expect(broadAuditSection).toContain('evidence_kind')
    expect(broadAuditSection).toContain('block a complete audit')
  })

  test('buildBroadAuditSection finalization variants interpolate verbatim', () => {
    const implementationSection = buildBroadAuditSection(
      'proceed to implementation or the answer',
    )
    expect(implementationSection).toContain(
      'proceed to implementation or the answer',
    )
    const planSection = buildBroadAuditSection(
      'translate the findings into the durable plan packet below',
    )
    expect(planSection).toContain(
      'translate the findings into the durable plan packet below',
    )
  })

  test('gitDisciplineSection contains the required git-discipline topics (not byte-frozen)', () => {
    // gitDisciplineSection is advisory guidance that may evolve; only assert
    // topic coverage so future tightening does not silently drop a rule.
    expect(gitDisciplineSection).toContain('# Git Discipline')
    expect(gitDisciplineSection).toContain('git-committer')
    expect(gitDisciplineSection).toContain('Never push')
    expect(gitDisciplineSection).toContain('Never alter git config')
    expect(gitDisciplineSection).toContain('secrets')
    expect(gitDisciplineSection).toContain('runtime injects Git status')
    expect(gitDisciplineSection).toContain('git_branch')
  })

  test('gitDisciplineSection tells the orchestrator to pass owned_paths in git-committer params', () => {
    // git-committer requires params.owned_paths; a prompt-only or empty-params
    // spawn fails outright. Guard that the guidance names the required key so
    // the orchestrator supplies it instead of relying on the prose prompt.
    expect(gitDisciplineSection).toContain('owned_paths')
    expect(gitDisciplineSection).toContain('in params')
  })

  test('gitDisciplineSection warns that an empty/prompt-only git-committer spawn fails the spawn', () => {
    // Regression guard for the observed failure: spawning git-committer with
    // empty params ({}) fails with "Missing required: owned_paths". The
    // guidance must mark owned_paths REQUIRED and explain that omitting it via
    // an empty or prompt-only spawn fails outright, so the orchestrator does
    // not rely on the prose prompt alone and hit the same spawn rejection.
    expect(gitDisciplineSection).toContain('REQUIRED')
    expect(gitDisciplineSection).toContain('required field')
    expect(gitDisciplineSection).toContain('empty or prompt-only spawn')
    expect(gitDisciplineSection).toContain('fails the spawn')
  })

  test('gitDisciplineSection names the literal owned_paths key and the gate-block on early git-committer spawns', () => {
    // Two observed failures this guidance targets: (1) passing a wrong key
    // name (filePaths) instead of the literal owned_paths, and (2) attempting
    // the git-committer spawn before the gate passed. Guard that the guidance
    // names the exact key and the runtime gate-block message.
    expect(gitDisciplineSection).toContain('literally `owned_paths`')
    expect(gitDisciplineSection).toContain('filePaths')
    expect(gitDisciplineSection).toContain('Missing required: owned_paths')
    expect(gitDisciplineSection).toContain('git-committer withheld')
    // Wait-and-commit guidance added for gate ergonomics: the gate re-arms per
    // edit, the block is normal ordering (not an error), and the commit lands
    // automatically once the gate clears.
    expect(gitDisciplineSection).toContain('re-arms on every new edit')
    expect(gitDisciplineSection).toContain(
      'Treat this as normal ordering, not an error',
    )
    expect(gitDisciplineSection).toContain(
      'the commit will land automatically once the gate clears',
    )
  })

  test('gateAwarenessSection contains the required gate-awareness topics (not byte-frozen)', () => {
    // gateAwarenessSection is advisory guidance that may evolve; only assert
    // affirmative-state-first topic coverage so future tightening does not
    // silently drop GATE PENDING/PASSED, pending-set authority, or local-check
    // separation.
    expect(gateAwarenessSection).toContain(
      '# Automated Validation & Review Gate',
    )
    expect(gateAwarenessSection).toContain('GATE: PENDING')
    expect(gateAwarenessSection).toContain('GATE: PASSED')
    expect(gateAwarenessSection).toContain('final_response_allowed')
    expect(gateAwarenessSection).toContain('code-reviewer')
    expect(gateAwarenessSection).toContain('Manual re-spawn')
    expect(gateAwarenessSection).toContain('same pending set')
    expect(gateAwarenessSection).toContain('awaiting_validation')
    expect(gateAwarenessSection).toContain('run_targeted_validation')
    expect(gateAwarenessSection).toContain('is NOT the gate')
    expect(gateAwarenessSection).toContain(
      'does not clear reviewer findings by itself',
    )
    expect(gateAwarenessSection).toContain('does **not** unlock')
    expect(gateAwarenessSection).toContain('local checks')
    expect(gateAwarenessSection).toContain('Basher typecheck')
    expect(gateAwarenessSection).toContain('git-committer')
    expect(gateAwarenessSection).toContain('re-arms on every new edit')
    expect(gateAwarenessSection).toContain('tight-loop')
    expect(gateAwarenessSection).toContain('pendingGateFiles')
    expect(gateAwarenessSection).toContain('full related set')
    expect(gateAwarenessSection).toContain(
      'authoritative over conversational memory',
    )
    expect(gateAwarenessSection).toContain('gate-disabled modes')
    expect(gateAwarenessSection).not.toContain('run_file_change_hooks')
  })

  test('securityReviewSection contains the required security-review topics (not byte-frozen)', () => {
    // securityReviewSection is advisory guidance that may evolve; only assert
    // topic coverage so future tightening does not silently drop a rule.
    expect(securityReviewSection).toContain(
      '# Security-Sensitive File Patterns',
    )
    expect(securityReviewSection).toContain('security-reviewer')
    expect(securityReviewSection).toContain('advisory')
    expect(securityReviewSection).toContain('pre-edit')
    expect(securityReviewSection).toContain('auth')
    expect(securityReviewSection).toContain('secrets')
    expect(securityReviewSection).toContain('read-only')
  })

  test('specialistRoutingSection names the exact snapshot param contract for reviewer-family specialists', () => {
    // Reviewer-family spawns treat params.snapshot_id as optional under the
    // omit-for-manual contract: runtime-owned spawns pass the gate-owned v3
    // token (never bare get_change_review_bundle.snapshotId) and manual spawns
    // omit the key entirely, while security-reviewer requires changed_files +
    // snapshot_fingerprint.
    expect(specialistRoutingSection).toContain('snapshot_id')
    expect(specialistRoutingSection).toContain('gate-assigned opaque')
    expect(specialistRoutingSection).toContain('v3:')
    expect(specialistRoutingSection).toContain('get_change_review_bundle')
    expect(specialistRoutingSection).toContain('changed_files')
    expect(specialistRoutingSection).toContain('snapshot_fingerprint')
  })

  test('decisionCapturePolicySection is interpolated into both orchestrators', () => {
    // decisionCapturePolicySection is advisory guidance that may evolve; only
    // assert topic coverage plus that both orchestrators wire it in. It is
    // deliberately NOT asserted against the editor prompt: the editor's tool
    // set does not include record_decision, so the clause would be inert there.
    expect(decisionCapturePolicySection).toContain('# Decision Capture')
    expect(decisionCapturePolicySection).toContain('record_decision')

    const base2 = createBase2('default', {
      progressivePromptDisclosure: false,
    })
    const baseDeep = createBaseDeep()

    expect(base2.systemPrompt).toContain(decisionCapturePolicySection)
    expect(baseDeep.systemPrompt).toContain(decisionCapturePolicySection)
  })

  test('all three consumers interpolate shared sections and leave conditional sections gated', () => {
    // Frontend guidance stays conditional. Base2 opts into a request-tail
    // language profile instead of putting volatile project data in its
    // cached system prompt; base-deep and editor still use placeholders.
    // base2 progressive disclosure defaults ON (pointers to agents/guides/*);
    // force OFF here so this test asserts the full shared-section wiring.
    // Default-on pointer relocation is covered by base2-progressive-disclosure.
    const base2 = createBase2('default', {
      progressivePromptDisclosure: false,
    })
    const baseDeep = createBaseDeep()
    const editor = createCodeEditor({ model: 'opus' })

    expect(base2.systemPrompt).toContain(qualitySection)
    expect(base2.systemPrompt).not.toContain(PLACEHOLDER.FRONTEND_SECTION)
    expect(base2.programmaticConfig?.base2TurnContext).toBe(true)
    expect(base2.systemPrompt).not.toContain(PLACEHOLDER.LANGUAGE_PROFILE)
    expect(base2.systemPrompt).not.toContain(frontendSection)
    expect(base2.systemPrompt).toContain(gateAwarenessSection)
    expect(base2.systemPrompt).toContain(gitDisciplineSection)
    expect(base2.systemPrompt).toContain(securityReviewSection)
    expect(base2.systemPrompt).toContain(specialistRoutingSection)
    expect(base2.systemPrompt).toContain(preReviewSelfCheckSection)

    expect(baseDeep.systemPrompt).toContain(qualitySection)
    expect(baseDeep.systemPrompt).toContain(PLACEHOLDER.FRONTEND_SECTION)
    expect(baseDeep.systemPrompt).toContain(PLACEHOLDER.LANGUAGE_PROFILE)
    expect(baseDeep.systemPrompt).not.toContain(frontendSection)
    expect(baseDeep.systemPrompt).toContain(gateAwarenessSection)
    expect(baseDeep.systemPrompt).toContain(gitDisciplineSection)
    expect(baseDeep.systemPrompt).toContain(securityReviewSection)
    expect(baseDeep.systemPrompt).toContain(specialistRoutingSection)
    expect(baseDeep.systemPrompt).toContain(preReviewSelfCheckSection)

    // gitDisciplineSection is intentionally NOT interpolated into the editor —
    // the editor is for code editing, not git work; the git-committer agent
    // owns the detailed commit workflow.
    // securityReviewSection is intentionally NOT interpolated into the editor
    // — the orchestrator decides when to spawn security-reviewer; the editor
    // implements the (already-reviewed) change.
    expect(editor.instructionsPrompt).toContain(qualitySection)
    expect(editor.instructionsPrompt).toContain(PLACEHOLDER.FRONTEND_SECTION)
    expect(editor.instructionsPrompt).toContain(PLACEHOLDER.LANGUAGE_PROFILE)
    expect(editor.instructionsPrompt).not.toContain(frontendSection)
    // preReviewSelfCheckSection IS interpolated into the editor so the
    // implementer self-checks its diff against the reviewer rubric before
    // returning.
    expect(editor.instructionsPrompt).toContain(preReviewSelfCheckSection)
  })

  test('base2 emits project language guidance only in its advisory turn context', () => {
    const common = { taskText: 'Update src/widget.rs', now: 0, logger: testLogger }
    const empty = buildBase2TurnContextMessage({ ...common, taskText: 'Summarize the project overview', fileContext: mockFileContext })
    const rust = buildBase2TurnContextMessage({
      ...common,
      fileContext: {
        ...mockFileContext,
        fileTree: [{ type: 'file', name: 'widget.rs', filePath: 'src/widget.rs' }],
      },
    })

    expect(rust.tags).toContain('BASE2_TURN_CONTEXT')
    expect(rust.timeToLive).toBe('agentStep')
    expect(JSON.stringify(rust.content)).toContain('Rust')
    expect(JSON.stringify(empty.content)).not.toContain('Rust')
  })

  test('base2 inline Code Editing Mandates keeps topic parity with qualitySection', () => {
    // base2 keeps an always-inline '# Code Editing Mandates' block that
    // restates the canonical craftsmanship rules in its own wording, so the
    // default disclosure-ON surface (where qualitySection becomes a guide
    // pointer) still carries them inline. That duplication is intentional and
    // documented at the qualitySectionPointer declaration in base2.ts; this
    // guard pins the shared topic labels on both copies so dropping a rule from
    // either side fails here instead of letting the two silently diverge.
    const system = createBase2('default').systemPrompt as string
    const heading = '# Code Editing Mandates'
    const start = system.indexOf(heading)
    expect(
      start >= 0 ? 'present' : 'base2 system prompt lost its inline mandates',
    ).toBe('present')
    const afterHeading = system.slice(start + heading.length)
    const end = afterHeading.indexOf('\n# ')
    expect(
      end > 0
        ? 'bounded'
        : 'inline Code Editing Mandates block is no longer followed by a heading',
    ).toBe('bounded')
    const inlineMandates = afterHeading.slice(0, end)

    // Bullet labels only (no leading dash): the inline copy uses slightly
    // different indentation for some bullets, but a missing topic must fail.
    const sharedTopicLabels = [
      '**Conventions:**',
      '**Libraries/Frameworks:**',
      '**Style & Structure:**',
      '**Idiomatic Changes:**',
      '**Simplicity & Minimalism:**',
      '**Code Reuse:**',
      '**Refactoring Awareness:**',
      '**Testing:**',
      '**Package Management:**',
      '**Code Hygiene:**',
    ]
    for (const label of sharedTopicLabels) {
      expect(
        inlineMandates.includes(label)
          ? 'inline'
          : `inline Code Editing Mandates lost ${label}`,
      ).toBe('inline')
      expect(
        qualitySection.includes(label)
          ? 'canonical'
          : `qualitySection lost ${label}`,
      ).toBe('canonical')
    }
    // The no-any rule is labelled slightly differently on each side, so pin the
    // shared prose instead of the bullet label.
    expect(inlineMandates).toContain('Don\'t type cast as "any"')
    expect(qualitySection).toContain('Don\'t type cast as "any"')
  })

  test('base2 system prompt routes content search to the code_search tool', () => {
    // Root content search is the code_search tool only; the code-searcher
    // agent was removed, so the prompt must not name it anywhere. Guard the
    // semantic content without freezing the exact wording.
    const base2 = createBase2('default')

    expect(base2.systemPrompt).toContain('code_search')
    expect(base2.systemPrompt).not.toContain('code-searcher')
    expect(base2.systemPrompt).not.toContain('not granted to you as root')
  })

  test('base2 system prompt names the required basher spawn param', () => {
    // Regression guard for an observed spawn failure: basher requires
    // params.command. The prompt must name that required key so the
    // orchestrator supplies it in params instead of relying on the prose
    // prompt and hitting a spawn rejection.
    const base2 = createBase2('default')

    expect(base2.systemPrompt).toContain('params.command')
  })
})

describe('outputHygieneSection', () => {
  test('is byte-stable (snapshot) and interpolates into both deep consumers', () => {
    expect(outputHygieneSection).toMatchSnapshot()
    expect(outputHygieneSection).toContain('# Output hygiene')
    // The named failure mode: models echo harness-injected pseudo-XML into
    // visible output, so the contract must name the tag explicitly.
    expect(outputHygieneSection).toContain('<system_warning>')

    const base2 = createBase2('default', {
      progressivePromptDisclosure: false,
    })
    const baseDeep = createBaseDeep()

    expect(base2.systemPrompt).toContain(outputHygieneSection)
    expect(baseDeep.systemPrompt).toContain(outputHygieneSection)
  })
})
