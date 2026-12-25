import { describe, expect, test } from 'bun:test'

import {
  evaluateFeatureMatrixResults,
  runCAddressUndefinedSanitizer,
  runGoRaceCheck,
} from '../runtime-sanitizers'

const C_HEAP_OVERFLOW = `#include <stdlib.h>
int main(void) {
    int *buf = (int *)malloc(2 * sizeof(int));
    buf[0] = 1;
    buf[1] = 2;
    buf[2] = 3; // Seeded heap-buffer-overflow caught by ASan
    free(buf);
    return 0;
}
`

const C_FIXED_WORKLOAD = `#include <stdlib.h>
int main(void) {
    int *buf = (int *)malloc(3 * sizeof(int));
    buf[0] = 1;
    buf[1] = 2;
    buf[2] = 3;
    int sum = buf[0] + buf[1] + buf[2];
    free(buf);
    return sum == 6 ? 0 : 1;
}
`

const GO_RACED_COUNTER = `package counter

import "sync"

func IncrementConcurrently(n int) int {
	total := 0
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			total++ // Seeded data race caught by go test -race
		}()
	}
	wg.Wait()
	return total
}
`

const GO_FIXED_COUNTER = `package counter

import "sync"

func IncrementConcurrently(n int) int {
	total := 0
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			mu.Lock()
			total++
			mu.Unlock()
		}()
	}
	wg.Wait()
	return total
}
`

const GO_COUNTER_TEST = `package counter

import "testing"

func TestIncrementConcurrently(t *testing.T) {
	got := IncrementConcurrently(32)
	if got != 32 {
		t.Fatalf("expected 32, got %d", got)
	}
}
`

describe('TV-11 runtime sanitizers & regression gates (real C ASan/UBSan + Go -race)', () => {
  test('real C ASan/UBSan detects heap-buffer-overflow and clears only on clean rerun of fixed workload', () => {
    const buggy = runCAddressUndefinedSanitizer({
      planId: 'tv11-asan-bug',
      scope: 'workload.c',
      cSource: C_HEAP_OVERFLOW,
    })
    expect(buggy.result.outcome).toBe('fail')
    expect(buggy.findings.some((f) => f.sanitizer === 'AddressSanitizer')).toBe(true)
    expect(buggy.globalAbsenceClaimed).toBe(false)

    const fixed = runCAddressUndefinedSanitizer({
      planId: 'tv11-asan-fix',
      scope: 'workload.c',
      cSource: C_FIXED_WORKLOAD,
    })
    expect(fixed.result.outcome).toBe('pass')
    expect(fixed.findings).toHaveLength(0)
    expect(fixed.result.notice).toContain('no global absence of UB claimed')
  }, 30_000)

  test('real Go -race catches seeded data race, records named tests, and verifies mutex repair across repeats', () => {
    const buggy = runGoRaceCheck({
      planId: 'tv11-gorace-bug',
      scope: 'counter',
      goModName: 'openbuff.dev/counter',
      files: {
        'counter.go': GO_RACED_COUNTER,
        'counter_test.go': GO_COUNTER_TEST,
      },
      requiredTests: 1,
      repeatCount: 2,
    })
    expect(buggy.result.outcome).toBe('fail')
    expect(buggy.findings.some((f) => f.sanitizer === 'GoRaceDetector')).toBe(true)
    expect(buggy.observedTestNames).toContain('TestIncrementConcurrently')

    const fixed = runGoRaceCheck({
      planId: 'tv11-gorace-fix',
      scope: 'counter',
      goModName: 'openbuff.dev/counter',
      files: {
        'counter.go': GO_FIXED_COUNTER,
        'counter_test.go': GO_COUNTER_TEST,
      },
      requiredTests: 1,
      repeatCount: 2,
    })
    expect(fixed.result.outcome).toBe('pass')
    expect(fixed.findings).toHaveLength(0)
    expect(fixed.observedTestNames).toEqual(['TestIncrementConcurrently'])
    expect(fixed.globalAbsenceClaimed).toBe(false)
  }, 45_000)

  test('missing compiler/go reports unavailable and incomplete feature matrix stays inconclusive', () => {
    expect(
      runCAddressUndefinedSanitizer({
        planId: 'unavail-cc',
        scope: 'a.c',
        cSource: C_FIXED_WORKLOAD,
        ccExecutable: '/nonexistent/cc-missing',
      }).result.outcome,
    ).toBe('unavailable')

    expect(
      runGoRaceCheck({
        planId: 'unavail-go',
        scope: 'counter',
        goModName: 'openbuff.dev/counter',
        files: { 'counter.go': GO_FIXED_COUNTER },
        requiredTests: 1,
        goExecutable: '/nonexistent/go-missing',
      }).result.outcome,
    ).toBe('unavailable')

    const incompleteMatrix = evaluateFeatureMatrixResults({
      totalDeclaredConfigs: 4,
      observedConfigs: [
        { features: [], passed: true },
        { features: ['json'], passed: true },
      ],
    })
    expect(incompleteMatrix.outcome).toBe('inconclusive')
    expect(incompleteMatrix.completeMatrix).toBe(false)
  })
})
