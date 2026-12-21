import { describe, expect, test } from 'bun:test'

import { SUPPORTED_LANGUAGE_IDS } from '../language-capabilities'
import { LANGUAGE_CAPABILITY_MANIFEST_VERSION, buildLanguageCapabilityManifest } from '../language-capability-manifest'
import { getLspDocumentLanguageId } from '../language-profiles'
import {
  VERIFICATION_TARGET_LIST,
  VERIFICATION_TARGET_MANIFEST_VERSION,
  buildVerificationTargetSupportManifest,
  descriptorsForTargetPath,
  editorLanguageForVerificationTarget,
  targetOperationSupport,
  verificationTargetDescriptor,
} from '../verification-targets'

describe('verification target registry and V1 compatibility', () => {
  test('preserves all legacy language IDs and serializes the versioned support manifest', () => {
    expect(SUPPORTED_LANGUAGE_IDS).toHaveLength(12)
    for (const languageId of SUPPORTED_LANGUAGE_IDS) {
      const descriptor = verificationTargetDescriptor(`editor.${languageId}`)
      expect(descriptor?.languageId).toBe(languageId)
      expect(descriptor?.operations).toContain('parse')
      expect(descriptor?.operations).toContain('joinedValidation')
    }
    const manifest = buildVerificationTargetSupportManifest()
    expect(manifest.legacyLanguageManifestVersion).toBe(LANGUAGE_CAPABILITY_MANIFEST_VERSION)
    expect(manifest.schemaVersion).toBe(VERIFICATION_TARGET_MANIFEST_VERSION)
    expect(buildLanguageCapabilityManifest().schemaVersion).toBe(1)
    expect(new Set(VERIFICATION_TARGET_LIST.map((target) => target.id)).size).toBe(VERIFICATION_TARGET_LIST.length)
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest)
  })

  test('classifies schema, hardware, model, native, scene, and database families without faking an LSP', () => {
    const cases = [
      ['ffi/interface.proto', 'schema.protobuf'],
      ['api/openapi.yaml', 'schema.openapi'],
      ['api/types.schema.json', 'schema.json-schema'],
      ['component.wit', 'schema.wit'],
      ['migrations/002.sql', 'database.sql'],
      ['sim/top.sv', 'hardware.systemverilog'],
      ['sim/top.cu', 'hardware.cuda'],
      ['proof/List.lean', 'model.lean'],
      ['proof/Sets.dfy', 'model.dafny'],
      ['protocol/Channel.tla', 'model.tla-plus'],
      ['facts/Impact.dl', 'model.datalog'],
      ['scene/World.tscn', 'game.godot'],
      ['pkg/module.wasm', 'artifact.webassembly'],
      ['pkg/native.so', 'artifact.native'],
      ['trace/run.vcd', 'trace.hardware'],
    ] as const
    for (const [file, expected] of cases) {
      expect(descriptorsForTargetPath(file).map((target) => target.id)).toContain(expected)
      expect(verificationTargetDescriptor(expected)?.languageId).toBeUndefined()
      expect(verificationTargetDescriptor(expected)?.documentLanguageId).toBeUndefined()
    }
    expect(verificationTargetDescriptor('artifact.webassembly')?.operations).not.toContain('parse')
  })

  test('keeps ambiguous HDL/Coq and MATLAB suffixes visible instead of guessing', () => {
    const proof = descriptorsForTargetPath('proof/Typed.v').map((target) => target.id)
    expect(proof).toEqual(expect.arrayContaining(['hardware.verilog', 'model.coq']))
    const matrix = descriptorsForTargetPath('analysis/Model.m').map((target) => target.id)
    expect(matrix).toContain('scientific.matlab')
    expect(descriptorsForTargetPath('notes.not-a-language')).toEqual([])
    expect(descriptorsForTargetPath('proof/_CoqProject').map((target) => target.id)).toEqual(['model.coq'])
    expect(descriptorsForTargetPath('proof/_coqproject')).toEqual([])
    expect(descriptorsForTargetPath('native/CMakeLists.txt').map((target) => target.id)).toContain('config.cmake')
    expect(descriptorsForTargetPath('api/types.schema.json').map((target) => target.id)).toEqual(['schema.json-schema'])
  })

  test('maps editor source identities separately from target operations', () => {
    expect(getLspDocumentLanguageId('src/component.tsx')).toBe('typescriptreact')
    expect(editorLanguageForVerificationTarget('src/component.tsx')).toEqual({
      family: 'typescript', profileId: 'typescript', documentLanguageId: 'typescriptreact',
    })
    expect(targetOperationSupport(verificationTargetDescriptor('editor.rust')!, 'refactor')).toEqual({ supported: true })
    expect(targetOperationSupport(verificationTargetDescriptor('artifact.native')!, 'refactor')).toEqual({
      supported: false,
      reason: 'refactor is not declared for verification target "artifact.native".',
    })
  })
})
