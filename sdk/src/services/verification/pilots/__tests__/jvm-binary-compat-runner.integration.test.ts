import { describe, expect, test } from 'bun:test'

import { runJvmBinaryUpgradeRehearsal } from '../jvm-binary-compat-runner'

const BASELINE_LIB_KT = `package demo

object Greeter {
    @JvmStatic
    fun greet(name: String): String = "Hello, $name"
}
`

// Classic Kotlin binary-breaking / Kotlin-source-compatible change:
// replacing 1-arg method with 2-arg default-parameter method removes the 1-arg JVM descriptor!
const BROKEN_BINARY_LIB_KT = `package demo

object Greeter {
    @JvmStatic
    fun greet(name: String, prefix: String = "Hello"): String = "$prefix, $name"
}
`

// Repaired: restores the exact 1-arg forwarding overload alongside the 2-arg form.
const REPAIRED_LIB_KT = `package demo

object Greeter {
    @JvmStatic
    fun greet(name: String): String = greet(name, "Hello")

    @JvmStatic
    fun greet(name: String, prefix: String): String = "$prefix, $name"
}
`

const KOTLIN_CONSUMER_KT = `import demo.Greeter

fun main() {
    println(Greeter.greet("World"))
}
`

const JAVA_CONSUMER_JAVA = `import demo.Greeter;

public class JavaConsumer {
    public static void main(String[] args) {
        System.out.println(Greeter.greet("World"));
    }
}
`

describe('TV-30 Kotlin & Java binary vs. source upgrade rehearsal (real kotlinc + javac + java)', () => {
  test('default-arg replacement passes recompiled Kotlin source while failing precompiled Kotlin & Java bytecode with NoSuchMethodError', () => {
    const report = runJvmBinaryUpgradeRehearsal({
      planId: 'tv30-broken-binary',
      baselineLibKotlin: BASELINE_LIB_KT,
      candidateLibKotlin: BROKEN_BINARY_LIB_KT,
      kotlinConsumerSource: KOTLIN_CONSUMER_KT,
      kotlinConsumerMainClass: 'KotlinConsumerKt',
      javaConsumerSource: JAVA_CONSUMER_JAVA,
      javaConsumerMainClass: 'JavaConsumer',
      expectedOutput: 'Hello, World',
    })

    expect(report.baselineBinaryPassed).toBe(true)
    expect(report.result.outcome).toBe('fail')

    // Binary compatibility fails with NoSuchMethodError while consumer bytecode digests stay unchanged
    expect(report.candidateBinaryCompatibility.passed).toBe(false)
    for (const c of report.candidateBinaryCompatibility.consumers) {
      expect(c.bytecodeUnchanged).toBe(true)
      expect(c.passed).toBe(false)
      expect(c.errorClass).toBe('java.lang.NoSuchMethodError')
    }

    // Source compatibility distinguishes Kotlin (passes with default arg!) vs Java (fails without @JvmOverloads)
    const ktSrc = report.candidateSourceCompatibility.consumers.find((c) => c.consumer === 'kotlin')!
    const javaSrc = report.candidateSourceCompatibility.consumers.find((c) => c.consumer === 'java')!
    expect(ktSrc.passed).toBe(true)
    expect(javaSrc.passed).toBe(false)
  }, 60_000)

  test('restoring 1-arg forwarding overload passes BOTH unchanged precompiled bytecode and recompiled source for Kotlin and Java', () => {
    const report = runJvmBinaryUpgradeRehearsal({
      planId: 'tv30-repaired-binary',
      baselineLibKotlin: BASELINE_LIB_KT,
      candidateLibKotlin: REPAIRED_LIB_KT,
      kotlinConsumerSource: KOTLIN_CONSUMER_KT,
      kotlinConsumerMainClass: 'KotlinConsumerKt',
      javaConsumerSource: JAVA_CONSUMER_JAVA,
      javaConsumerMainClass: 'JavaConsumer',
      expectedOutput: 'Hello, World',
    })

    expect(report.baselineBinaryPassed).toBe(true)
    expect(report.candidateBinaryCompatibility.passed).toBe(true)
    expect(report.candidateSourceCompatibility.passed).toBe(true)
    expect(report.result.outcome).toBe('pass')
    for (const c of report.candidateBinaryCompatibility.consumers) {
      expect(c.bytecodeUnchanged).toBe(true)
      expect(c.passed).toBe(true)
    }
  }, 60_000)

  test('negative controls: tampered consumer bytecode is rejected and missing kotlinc reports unavailable', () => {
    const tampered = runJvmBinaryUpgradeRehearsal({
      planId: 'tv30-tampered',
      baselineLibKotlin: BASELINE_LIB_KT,
      candidateLibKotlin: REPAIRED_LIB_KT,
      kotlinConsumerSource: KOTLIN_CONSUMER_KT,
      kotlinConsumerMainClass: 'KotlinConsumerKt',
      javaConsumerSource: JAVA_CONSUMER_JAVA,
      javaConsumerMainClass: 'JavaConsumer',
      expectedOutput: 'Hello, World',
      tamperConsumerBytecode: true,
    })
    expect(tampered.result.outcome).toBe('fail')
    expect(tampered.candidateBinaryCompatibility.passed).toBe(false)
    expect(
      tampered.candidateBinaryCompatibility.consumers.find((c) => c.consumer === 'kotlin')
        ?.bytecodeUnchanged,
    ).toBe(false)

    const missing = runJvmBinaryUpgradeRehearsal({
      planId: 'tv30-missing-kotlinc',
      baselineLibKotlin: BASELINE_LIB_KT,
      candidateLibKotlin: REPAIRED_LIB_KT,
      kotlinConsumerSource: KOTLIN_CONSUMER_KT,
      kotlinConsumerMainClass: 'KotlinConsumerKt',
      javaConsumerSource: JAVA_CONSUMER_JAVA,
      javaConsumerMainClass: 'JavaConsumer',
      expectedOutput: 'Hello, World',
      kotlincExecutable: '/nonexistent/kotlinc-missing',
    })
    expect(missing.result.outcome).toBe('unavailable')
  }, 60_000)
})
