import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'

export const incidentSuiteId = 'incident-reproductions-suite'
export const reproductionFile = 'evals/repository-intelligence/reproductions.test.ts'
const suiteName = 'B0 disposable defect reproductions'

const defectSchema = z.object({
  id: z.string().regex(/^DEF-\d{3}$/),
  disposableReproduction: z.string().startsWith(`${reproductionFile}#`),
})

function inventory() {
  const bytes = readFileSync(new URL('./manifest.json', import.meta.url))
  const { defects } = z.object({ defects: defectSchema.array().nonempty() }).parse(JSON.parse(bytes.toString('utf8')))
  const entries = defects.map(({ id, disposableReproduction: reproduction }) => ({ id, reproduction,
    prefix: `${reproduction.slice(reproductionFile.length + 1)}: ` }))
  if (entries.some(({ prefix }) => !/^[a-z0-9-]+: $/.test(prefix)) ||
      new Set(entries.map(({ id }) => id)).size !== entries.length ||
      new Set(entries.map(({ prefix }) => prefix)).size !== entries.length) {
    throw new Error('Invalid incident inventory')
  }
  return { entries, sha256: createHash('sha256').update(bytes).digest('hex') }
}

const testCase = z.object({
  '@name': z.string(),
  '@file': z.string().transform((file) => file.replace(/\\/g, '/')).pipe(z.literal(reproductionFile)),
  '@assertions': z.string().regex(/^[1-9]\d*$/).transform(Number),
  failure: z.never().optional(),
  error: z.never().optional(),
  skipped: z.never().optional(),
})
const junit = z.object({ testsuites: z.object({
  '@tests': z.string().regex(/^[1-9]\d*$/).transform(Number),
  '@failures': z.literal('0'),
  '@skipped': z.literal('0'),
  testsuite: z.object({ testsuite: z.object({
    '@name': z.literal(suiteName),
    testcase: testCase.array().nonempty(),
  }) }),
}) })

export function recordIncidentInventory(report: string) {
  const { entries, sha256 } = inventory()
  const { testsuites: summary } = junit.parse(Bun.XML.parse(report))
  const cases = summary.testsuite.testsuite.testcase
  if (summary['@tests'] !== cases.length || new Set(cases.map((row) => row['@name'])).size !== cases.length) {
    throw new Error('Incident reproduction report has inconsistent case counts')
  }
  const incidents = entries.map(({ id, reproduction, prefix }) => {
    const matches = cases.filter((row) => row['@name'].startsWith(prefix))
    if (matches.length !== 1) throw new Error(`Expected one passing incident reproduction for ${id}`)
    return { id, reproduction, assertions: matches[0]!['@assertions'] }
  })
  return { manifestSha256: sha256, executed: cases.length, incidents }
}

const receipt = z.object({
  manifestSha256: z.string(),
  executed: z.number().int().positive(),
  incidents: z.array(z.object({
    id: z.string(), reproduction: z.string(), assertions: z.number().int().positive(),
  })),
})

export function verifyIncidentInventory(details: unknown): boolean {
  const parsed = receipt.safeParse(details)
  if (!parsed.success) return false
  const { entries, sha256 } = inventory()
  const { manifestSha256, executed, incidents } = parsed.data
  return manifestSha256 === sha256 && executed >= entries.length && incidents.length === entries.length &&
    entries.every(({ id, reproduction }, i) => incidents[i]?.id === id && incidents[i]?.reproduction === reproduction)
}
