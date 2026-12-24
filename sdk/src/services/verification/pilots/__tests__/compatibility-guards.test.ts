import { describe, expect, test } from 'bun:test'

import {
  checkCompatibilityToolAvailability,
  checkGraphQlCompatibility,
  checkJsonSchemaCompatibility,
  checkOpenApiCompatibility,
  checkProtobufCompatibility,
  checkWitComponentCompatibility,
} from '../compatibility-guards'

const DIALECT = 'https://json-schema.org/draft/2020-12/schema'

describe('TV-10 compatibility guards (JSON Schema, OpenAPI, GraphQL, Protobuf, WIT)', () => {
  test('JSON Schema: optional addition passes, newly required field fails against real baseline payload, missing $schema is inconclusive', () => {
    const base = {
      $schema: DIALECT,
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      additionalProperties: false,
    }
    const compatAdd = {
      ...base,
      properties: { id: { type: 'string' }, tag: { type: 'string' } },
    }
    const breakingReq = {
      ...base,
      required: ['id', 'sourceRevision'],
      properties: { id: { type: 'string' }, sourceRevision: { type: 'string' } },
    }
    const payloads = [{ id: 'legacy-1', payload: { id: 'ord-1' } }]

    const pass = checkJsonSchemaCompatibility({
      planId: 'p1',
      scope: 'order.schema.json',
      baseline: base,
      candidate: compatAdd,
      baselinePayloads: payloads,
    })
    expect(pass.result.outcome).toBe('pass')
    expect(pass.compatibleAdditions).toBe(1)

    const fail = checkJsonSchemaCompatibility({
      planId: 'p2',
      scope: 'order.schema.json',
      baseline: base,
      candidate: breakingReq,
      baselinePayloads: payloads,
    })
    expect(fail.result.outcome).toBe('fail')
    expect(fail.breakingChanges.some((b) => b.consumer === 'legacy-1')).toBe(true)

    const missingDialect = checkJsonSchemaCompatibility({
      planId: 'p3',
      scope: 'order.schema.json',
      baseline: { type: 'object' },
      candidate: compatAdd,
    })
    expect(missingDialect.result.outcome).toBe('inconclusive')
  })

  test('OpenAPI 3.x: new endpoint passes, removed response field fails, non-3.x is inconclusive', () => {
    const base = {
      openapi: '3.1.0',
      paths: { '/orders': { get: { requiredParams: ['limit'], responseFields: ['id', 'total'] } } },
    }
    const add = {
      openapi: '3.1.0',
      paths: {
        ...base.paths,
        '/health': { get: { responseFields: ['ok'] } },
      },
    }
    const broken = {
      openapi: '3.1.0',
      paths: { '/orders': { get: { requiredParams: ['limit', 'tenantId'], responseFields: ['id'] } } },
    }

    expect(checkOpenApiCompatibility({ planId: 'o1', scope: 'api.yaml', baseline: base, candidate: add }).result.outcome).toBe('pass')
    const fail = checkOpenApiCompatibility({ planId: 'o2', scope: 'api.yaml', baseline: base, candidate: broken })
    expect(fail.result.outcome).toBe('fail')
    expect(fail.breakingChanges).toHaveLength(2)

    const badVer = checkOpenApiCompatibility({
      planId: 'o3',
      scope: 'api.yaml',
      baseline: { openapi: '2.0', paths: {} },
      candidate: base,
    })
    expect(badVer.result.outcome).toBe('inconclusive')
  })

  test('GraphQL: removed field breaks named known operation and partial corpus is disclosed', () => {
    const base = { types: { Order: { id: 'ID!', total: 'Int!' } } }
    const cand = { types: { Order: { id: 'ID!' } } }
    const ops = [{ operationName: 'GetOrderSummary', usedFields: ['Order.id', 'Order.total'] }]

    const fail = checkGraphQlCompatibility({
      planId: 'g1',
      scope: 'schema.graphql',
      baseline: base,
      candidate: cand,
      knownOperations: ops,
      operationCorpusComplete: false,
    })
    expect(fail.result.outcome).toBe('fail')
    expect(fail.breakingChanges.some((b) => b.consumer === 'GetOrderSummary')).toBe(true)
    expect(fail.disclosures[0]).toContain('partial')
  })

  test('Protobuf WIRE vs PACKAGE mode and WIT component interface guards', () => {
    const pBase = {
      packageName: 'acme.orders.v1',
      messages: { Order: [{ number: 1, name: 'id', type: 'string' }] },
    }
    const pRename = {
      packageName: 'acme.orders.v1',
      messages: { Order: [{ number: 1, name: 'order_id', type: 'string' }] },
    }

    // Field rename is WIRE-compatible (same field number & type), but fails PACKAGE/FILE source mode!
    expect(
      checkProtobufCompatibility({ planId: 'pb1', scope: 'order.proto', mode: 'WIRE', baseline: pBase, candidate: pRename })
        .result.outcome,
    ).toBe('pass')
    expect(
      checkProtobufCompatibility({ planId: 'pb2', scope: 'order.proto', mode: 'PACKAGE', baseline: pBase, candidate: pRename })
        .result.outcome,
    ).toBe('fail')

    const witBase = { world: 'orders', exports: { price: 'func(id: string) -> u64' } }
    const witBroken = { world: 'orders', exports: { price: 'func(id: string) -> s32' } }
    expect(
      checkWitComponentCompatibility({ planId: 'w1', scope: 'orders.wit', baseline: witBase, candidate: witBroken })
        .result.outcome,
    ).toBe('fail')

    // Missing optional CLI tools report unavailable honestly
    const probe = checkCompatibilityToolAvailability('abidiff')
    expect(typeof probe.available).toBe('boolean')
  })
})
