import { createHash } from 'node:crypto'

/**
 * Process-local registry of trusted `handleSteps` generator functions.
 *
 * `Function.prototype.toString()` plus `new Function` re-creates a generator in
 * the global scope, so module constants, imported helpers and captured
 * configuration become ReferenceErrors. Locally loaded agent code is trusted
 * in-process code, so instead of round-tripping it through source text the
 * loader/SDK registers the live function here and the template carries only an
 * opaque reference. The reference is bound to the function's exact source: a
 * consumer resolves it only when the template's serialized source still equals
 * the registered function's source, so a reference can never select different
 * code than the template declares.
 *
 * A reference never crosses a process boundary. In another process it resolves
 * to nothing and the caller must fall back to (or refuse) the source-only
 * transport; this registry deliberately does not pretend otherwise.
 */
type GeneratorFn = (...args: never[]) => unknown

const idByFunction = new WeakMap<GeneratorFn, string>()
const functionById = new Map<string, WeakRef<GeneratorFn>>()
let sequence = 0

const GeneratorFunction = Object.getPrototypeOf(function* () {})
  .constructor as FunctionConstructor

export function isGeneratorFunction(value: unknown): value is GeneratorFn {
  return typeof value === 'function' && value instanceof GeneratorFunction
}

export function sourceSha256(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex')
}

/**
 * Register a live generator function and return its opaque reference.
 * Registering the same function again returns the same reference. Returns
 * undefined for anything that is not a generator function.
 */
export function registerTrustedHandleSteps(fn: unknown): string | undefined {
  if (!isGeneratorFunction(fn)) return undefined
  const existing = idByFunction.get(fn)
  if (existing && functionById.get(existing)?.deref() === fn) return existing
  // The counter keeps two closures with byte-identical source distinct: source
  // equality does not imply equal captured state.
  const id = `ths1:${sourceSha256(fn.toString())}:${++sequence}`
  idByFunction.set(fn, id)
  functionById.set(id, new WeakRef(fn))
  return id
}

/**
 * Resolve a reference to the registered function only when the declared
 * serialized source matches that function's own source.
 */
export function resolveTrustedHandleSteps(
  ref: unknown,
  declaredSource: string,
): GeneratorFn | undefined {
  if (typeof ref !== 'string') return undefined
  const fn = functionById.get(ref)?.deref()
  if (!fn) {
    functionById.delete(ref)
    return undefined
  }
  return fn.toString() === declaredSource ? fn : undefined
}
