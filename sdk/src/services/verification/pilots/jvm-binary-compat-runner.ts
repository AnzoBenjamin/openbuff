import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type JvmUpgradeRehearsalInput = Readonly<{
  planId: string
  /** Baseline Kotlin library source (.kt) compiled into lib-baseline.jar. */
  baselineLibKotlin: string
  /** Candidate Kotlin library source (.kt) compiled into lib-candidate.jar. */
  candidateLibKotlin: string
  /** Kotlin consumer source compiled ONCE against baseline and replayed against candidate, plus separately recompiled for source compat. */
  kotlinConsumerSource: string
  /** Main class name for the Kotlin consumer (e.g. 'KotlinConsumerKt'). */
  kotlinConsumerMainClass: string
  /** Java consumer source compiled ONCE against baseline and replayed against candidate, plus separately recompiled for source compat. */
  javaConsumerSource: string
  /** Main class name for the Java consumer (e.g. 'JavaConsumer'). */
  javaConsumerMainClass: string
  /** Expected stdout from each consumer when functioning properly. */
  expectedOutput: string
  kotlincExecutable?: string
  javacExecutable?: string
  javaExecutable?: string
  /** Negative control: tamper consumer bytecode before binary replay to ensure digest check catches it. */
  tamperConsumerBytecode?: boolean
}>

export type JvmConsumerCheckOutcome = Readonly<{
  consumer: 'kotlin' | 'java'
  bytecodeSha256Before: string
  bytecodeSha256After: string
  bytecodeUnchanged: boolean
  passed: boolean
  errorClass?: string
  stdout: string
  stderr: string
}>

export type JvmUpgradeRehearsalReport = Readonly<{
  result: VerificationResult
  jdkVersion: string
  kotlinVersion: string
  baselineBinaryPassed: boolean
  candidateBinaryCompatibility: Readonly<{
    passed: boolean
    consumers: readonly JvmConsumerCheckOutcome[]
  }>
  candidateSourceCompatibility: Readonly<{
    passed: boolean
    consumers: readonly Readonly<{ consumer: 'kotlin' | 'java'; passed: boolean; stderr: string }>[]
  }>
  notice: string
}>

const sha256File = (filePath: string) =>
  createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')

function runJvmTool(
  bin: string,
  args: readonly string[],
  cwd: string,
  timeoutMs = 60_000,
): { ok: true; stdout: string; stderr: string } | { ok: false; stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(bin, [...args], {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, stdout, stderr: '' }
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer }
    return {
      ok: false,
      exitCode: typeof err.status === 'number' ? err.status : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') ?? '',
      stderr: typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? '',
    }
  }
}

function detectLinkageError(stderr: string): string | undefined {
  const m = /(java\.lang\.(?:NoSuchMethodError|IncompatibleClassChangeError|NoSuchFieldError|LinkageError|AbstractMethodError))/.exec(
    stderr,
  )
  return m?.[1]
}

function hashDirectoryClasses(dir: string): string {
  const hash = createHash('sha256')
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.class') || f.endsWith('.jar'))
    .sort()
  for (const f of files) {
    hash.update(f)
    hash.update(fs.readFileSync(path.join(dir, f)))
  }
  return hash.digest('hex')
}

/**
 * TV-30 real Kotlin & Java binary vs. source upgrade rehearsal.
 * 1) Builds baseline library JAR and compiles Kotlin + Java consumers ONCE against it.
 * 2) Captures consumer bytecode SHA-256 digests and verifies baseline execution.
 * 3) Substitutes ONLY the candidate library JAR on an isolated runtime classpath (zero recompilation),
 *    verifying consumer bytecode digests remain identical and catching LinkageError / NoSuchMethodError.
 * 4) Separately recompiles source consumers in a fresh directory against candidate to report
 *    source compatibility independently of binary compatibility.
 */
export function runJvmBinaryUpgradeRehearsal(
  input: JvmUpgradeRehearsalInput,
): JvmUpgradeRehearsalReport {
  const kotlincBin = input.kotlincExecutable ?? 'kotlinc'
  const javacBin = input.javacExecutable ?? 'javac'
  const javaBin = input.javaExecutable ?? 'java'
  const manifestHash = createHash('sha256')
    .update(input.baselineLibKotlin)
    .update('\0')
    .update(input.candidateLibKotlin)
    .digest('hex')

  const makeUnavailable = (reason: string): JvmUpgradeRehearsalReport =>
    Object.freeze({
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `jvm-${randomUUID().slice(0, 8)}`,
        planId: input.planId,
        adapterId: 'jvm-binary-compat-rehearsal',
        adapterVersion: '1.0.0',
        toolchainVersion: 'unavailable',
        projectRoot: '<scratch>',
        scope: 'kotlin-java-upgrade',
        inputManifestHash: manifestHash,
        outcome: 'unavailable',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: false,
        payload: Object.freeze({
          kind: 'compatibility' as const,
          breakingChanges: Object.freeze([]),
          compatibleAdditions: 0,
        }),
        evidenceRefs: Object.freeze([]),
        notice: reason,
      }),
      jdkVersion: 'unavailable',
      kotlinVersion: 'unavailable',
      baselineBinaryPassed: false,
      candidateBinaryCompatibility: Object.freeze({ passed: false, consumers: Object.freeze([]) }),
      candidateSourceCompatibility: Object.freeze({ passed: false, consumers: Object.freeze([]) }),
      notice: reason,
    })

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tv30-jvm-'))
  try {
    const kVer = runJvmTool(kotlincBin, ['-version'], scratch, 15_000)
    const jVer = runJvmTool(javacBin, ['-version'], scratch, 10_000)
    const rVer = runJvmTool(javaBin, ['-version'], scratch, 10_000)
    if (!kVer.ok || !jVer.ok || !rVer.ok) {
      return makeUnavailable('Kotlin (kotlinc) or JDK (javac/java) toolchain is unavailable on this host.')
    }
    const kotlinVersion = (kVer.stdout || kVer.stderr).trim().split(/\r?\n/)[0] ?? 'kotlinc'
    const jdkVersion = (jVer.stdout || jVer.stderr).trim().split(/\r?\n/)[0] ?? 'javac'
    const toolchainVersion = `${kotlinVersion}; ${jdkVersion}`

    // Build baseline & candidate library JARs (include-runtime so java -cp needs no external stdlib)
    const baseLibKt = path.join(scratch, 'LibBase.kt')
    const candLibKt = path.join(scratch, 'LibCand.kt')
    const baseLibJar = path.join(scratch, 'lib-baseline.jar')
    const candLibJar = path.join(scratch, 'lib-candidate.jar')
    fs.writeFileSync(baseLibKt, input.baselineLibKotlin, 'utf8')
    fs.writeFileSync(candLibKt, input.candidateLibKotlin, 'utf8')

    const buildBase = runJvmTool(kotlincBin, [baseLibKt, '-include-runtime', '-d', baseLibJar], scratch)
    if (!buildBase.ok) {
      return makeUnavailable(`Failed to build baseline library JAR: ${buildBase.stderr}`)
    }
    const buildCand = runJvmTool(kotlincBin, [candLibKt, '-include-runtime', '-d', candLibJar], scratch)
    if (!buildCand.ok) {
      return makeUnavailable(`Failed to build candidate library JAR: ${buildCand.stderr}`)
    }

    // Compile Kotlin & Java consumers ONCE against baseline library JAR
    const baseConsDir = path.join(scratch, 'consumers-compiled-once')
    const ktConsDir = path.join(baseConsDir, 'kt')
    const javaConsDir = path.join(baseConsDir, 'java')
    fs.mkdirSync(ktConsDir, { recursive: true })
    fs.mkdirSync(javaConsDir, { recursive: true })

    const ktConsSrc = path.join(scratch, 'KotlinConsumer.kt')
    const javaConsSrc = path.join(scratch, `${input.javaConsumerMainClass}.java`)
    fs.writeFileSync(ktConsSrc, input.kotlinConsumerSource, 'utf8')
    fs.writeFileSync(javaConsSrc, input.javaConsumerSource, 'utf8')

    const ktConsJar = path.join(ktConsDir, 'kotlin-consumer.jar')
    const cKt = runJvmTool(kotlincBin, ['-cp', baseLibJar, ktConsSrc, '-d', ktConsJar], scratch)
    if (!cKt.ok) {
      return makeUnavailable(`Baseline Kotlin consumer failed to compile: ${cKt.stderr}`)
    }
    const cJava = runJvmTool(javacBin, ['-cp', baseLibJar, '-d', javaConsDir, javaConsSrc], scratch)
    if (!cJava.ok) {
      return makeUnavailable(`Baseline Java consumer failed to compile: ${cJava.stderr}`)
    }

    // Capture immutable consumer bytecode digests before running
    const ktDigestBefore = sha256File(ktConsJar)
    const javaDigestBefore = hashDirectoryClasses(javaConsDir)

    // Verify baseline execution with baseline JAR
    const sep = path.delimiter
    const runKtBase = runJvmTool(javaBin, ['-cp', `${ktConsJar}${sep}${baseLibJar}`, input.kotlinConsumerMainClass], scratch)
    const runJavaBase = runJvmTool(javaBin, ['-cp', `${javaConsDir}${sep}${baseLibJar}`, input.javaConsumerMainClass], scratch)
    const baselineBinaryPassed =
      runKtBase.ok &&
      runKtBase.stdout.trim() === input.expectedOutput.trim() &&
      runJavaBase.ok &&
      runJavaBase.stdout.trim() === input.expectedOutput.trim()

    if (input.tamperConsumerBytecode) {
      fs.appendFileSync(ktConsJar, Buffer.from([0x00]))
    }

    // Binary compatibility replay: substitute ONLY candLibJar on isolated runtime classpath
    const runKtCand = runJvmTool(javaBin, ['-cp', `${ktConsJar}${sep}${candLibJar}`, input.kotlinConsumerMainClass], scratch)
    const runJavaCand = runJvmTool(javaBin, ['-cp', `${javaConsDir}${sep}${candLibJar}`, input.javaConsumerMainClass], scratch)

    const ktDigestAfter = sha256File(ktConsJar)
    const javaDigestAfter = hashDirectoryClasses(javaConsDir)

    const ktBinaryOutcome: JvmConsumerCheckOutcome = Object.freeze({
      consumer: 'kotlin',
      bytecodeSha256Before: ktDigestBefore,
      bytecodeSha256After: ktDigestAfter,
      bytecodeUnchanged: ktDigestBefore === ktDigestAfter,
      passed:
        ktDigestBefore === ktDigestAfter &&
        runKtCand.ok &&
        runKtCand.stdout.trim() === input.expectedOutput.trim(),
      ...(runKtCand.ok ? {} : { errorClass: detectLinkageError(runKtCand.stderr) }),
      stdout: runKtCand.stdout.trim(),
      stderr: runKtCand.stderr.trim(),
    })

    const javaBinaryOutcome: JvmConsumerCheckOutcome = Object.freeze({
      consumer: 'java',
      bytecodeSha256Before: javaDigestBefore,
      bytecodeSha256After: javaDigestAfter,
      bytecodeUnchanged: javaDigestBefore === javaDigestAfter,
      passed:
        javaDigestBefore === javaDigestAfter &&
        runJavaCand.ok &&
        runJavaCand.stdout.trim() === input.expectedOutput.trim(),
      ...(runJavaCand.ok ? {} : { errorClass: detectLinkageError(runJavaCand.stderr) }),
      stdout: runJavaCand.stdout.trim(),
      stderr: runJavaCand.stderr.trim(),
    })

    const binaryPassed = baselineBinaryPassed && ktBinaryOutcome.passed && javaBinaryOutcome.passed

    // Source compatibility: clean separate recompile & execute against candLibJar
    const srcRecompDir = path.join(scratch, 'source-recompiled')
    const ktSrcJar = path.join(srcRecompDir, 'kt-recomp.jar')
    const javaSrcDir = path.join(srcRecompDir, 'java-recomp')
    fs.mkdirSync(javaSrcDir, { recursive: true })

    const recompKt = runJvmTool(kotlincBin, ['-cp', candLibJar, ktConsSrc, '-d', ktSrcJar], scratch)
    const execRecompKt = recompKt.ok
      ? runJvmTool(javaBin, ['-cp', `${ktSrcJar}${sep}${candLibJar}`, input.kotlinConsumerMainClass], scratch)
      : recompKt
    const ktSourcePassed =
      recompKt.ok && execRecompKt.ok && execRecompKt.stdout.trim() === input.expectedOutput.trim()

    const recompJava = runJvmTool(javacBin, ['-cp', candLibJar, '-d', javaSrcDir, javaConsSrc], scratch)
    const execRecompJava = recompJava.ok
      ? runJvmTool(javaBin, ['-cp', `${javaSrcDir}${sep}${candLibJar}`, input.javaConsumerMainClass], scratch)
      : recompJava
    const javaSourcePassed =
      recompJava.ok && execRecompJava.ok && execRecompJava.stdout.trim() === input.expectedOutput.trim()

    const sourcePassed = ktSourcePassed && javaSourcePassed

    const breakingChanges: { symbol: string; consumer?: string; reason: string }[] = []
    for (const c of [ktBinaryOutcome, javaBinaryOutcome]) {
      if (!c.bytecodeUnchanged) {
        breakingChanges.push({
          symbol: `${c.consumer}-bytecode`,
          consumer: c.consumer,
          reason: 'Consumer bytecode digest changed (accidental recompilation or tampering rejected).',
        })
      } else if (!c.passed) {
        breakingChanges.push({
          symbol: c.errorClass ?? 'binary-linkage',
          consumer: c.consumer,
          reason: `Binary compatibility failed for precompiled ${c.consumer} consumer: ${c.errorClass ?? c.stderr.slice(0, 200)}`,
        })
      }
    }

    const overallPass = binaryPassed && sourcePassed
    const notice = `Binary compat: ${binaryPassed ? 'PASS' : 'FAIL'}; Source compat: ${sourcePassed ? 'PASS' : 'FAIL'} (tested upgrade paths only).`

    return Object.freeze({
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `jvm-${randomUUID().slice(0, 8)}`,
        planId: input.planId,
        adapterId: 'jvm-binary-compat-rehearsal',
        adapterVersion: '1.0.0',
        toolchainVersion,
        projectRoot: scratch,
        scope: 'kotlin-java-upgrade',
        inputManifestHash: manifestHash,
        outcome: overallPass ? 'pass' : 'fail',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: true,
        payload: Object.freeze({
          kind: 'compatibility' as const,
          breakingChanges: Object.freeze(breakingChanges),
          compatibleAdditions: 0,
        }),
        evidenceRefs: Object.freeze([]),
        notice,
      }),
      jdkVersion,
      kotlinVersion,
      baselineBinaryPassed,
      candidateBinaryCompatibility: Object.freeze({
        passed: binaryPassed,
        consumers: Object.freeze([ktBinaryOutcome, javaBinaryOutcome]),
      }),
      candidateSourceCompatibility: Object.freeze({
        passed: sourcePassed,
        consumers: Object.freeze([
          Object.freeze({ consumer: 'kotlin' as const, passed: ktSourcePassed, stderr: execRecompKt.stderr.trim() }),
          Object.freeze({ consumer: 'java' as const, passed: javaSourcePassed, stderr: execRecompJava.stderr.trim() }),
        ]),
      }),
      notice,
    })
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
