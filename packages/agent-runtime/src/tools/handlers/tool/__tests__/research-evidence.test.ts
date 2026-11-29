import { describe, expect, test } from 'bun:test'
import { createWebSourceObservation } from '@codebuff/common/util/web-source-observation'

import {
  groundResearchOutput,
  observeResearch,
  researchMemo,
} from '../research-evidence'

const url = 'https://www.example.com/final'
const report = {
  questions: [
    {
      question: 'What is documented?',
      status: 'answered',
      answer: 'Verified text.',
      citations: [url],
    },
  ],
  sources: [{ url, title: 'invented title', textSha256: 'invented hash' }],
  skippedQuestions: [],
}

const scope = (key: string) => ({
  userInputId: key,
  agentRunId: 'researcher',
  clientSessionId: 'session',
})

describe('research citation evidence', () => {
  test('a search lead does not authorize an answered citation', () => {
    const memo = researchMemo(scope('snippet'))
    observeResearch(memo, [
      {
        type: 'json',
        value: {
          result: 'a matching snippet',
          links: [{ href: url, text: 'Guide' }],
        },
      },
    ])
    expect(groundResearchOutput(memo, report)).toHaveProperty('error')
  })

  test('binds an answered citation to the real source without crossing turns or agents', () => {
    const memo = researchMemo(scope('read'))
    const source = createWebSourceObservation({
      url,
      text: 'Verified text.',
      title: 'Guide',
      backend: 'agent-browser',
      truncated: true,
      now: 0,
    })
    observeResearch(memo, [
      {
        type: 'json',
        value: { backend: 'agent-browser', status: 'partial', source },
      },
    ])
    expect(
      groundResearchOutput(researchMemo(scope('read')), report),
    ).toMatchObject({
      value: {
        questions: [
          expect.objectContaining({
            citations: [url],
            sourceIds: [source.sourceId],
          }),
        ],
        sources: [source],
      },
    })
    expect(
      groundResearchOutput(researchMemo(scope('other-turn')), report),
    ).toHaveProperty('error')
    expect(
      groundResearchOutput(
        researchMemo({ ...scope('read'), agentRunId: 'other-agent' }),
        report,
      ),
    ).toHaveProperty('error')
  })

  test('keeps an unavailable question explicit without fabricating a source', () => {
    const memo = researchMemo(scope('blocked'))
    observeResearch(memo, [
      {
        type: 'json',
        value: {
          backend: 'agent-browser',
          status: 'blocked',
          errorMessage: 'HTTP 429',
        },
      },
    ])
    expect(
      groundResearchOutput(memo, {
        ...report,
        questions: [{ ...report.questions[0], status: 'failed' }],
      }),
    ).toMatchObject({
      value: {
        sources: [],
        skippedQuestions: ['What is documented?'],
        backendNotes: ['agent-browser blocked: HTTP 429'],
      },
    })
  })
})
