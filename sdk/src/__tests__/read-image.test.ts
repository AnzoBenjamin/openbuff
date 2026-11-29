import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { FILE_READ_STATUS } from '@codebuff/common/old-constants'
import {
  makeOutsideRoot,
  outsideRootsUsable,
  removeScratchParentIfEmpty,
} from '@codebuff/common/testing'
import { createNodeError } from '@codebuff/common/testing/errors'
import {
  configureExternalReadRoots,
  resetExternalReadRootsForTesting,
} from '@codebuff/common/util/project-path-containment'
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test'

import { readImages } from '../tools/read-image'

import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { PathLike } from 'node:fs'

afterAll(removeScratchParentIfEmpty)

function createMockFs(files: Record<string, Buffer>): CodebuffFileSystem {
  return {
    readFile: async (filePath: PathLike) => {
      const file = files[String(filePath)]
      if (file) return file
      throw createNodeError(
        `ENOENT: no such file or directory: ${filePath}`,
        'ENOENT',
      )
    },
    stat: async (filePath: PathLike) => {
      const file = files[String(filePath)]
      if (file) {
        return {
          size: file.length,
          isDirectory: () => false,
          isFile: () => true,
          atimeMs: Date.now(),
          mtimeMs: Date.now(),
        }
      }
      throw createNodeError(
        `ENOENT: no such file or directory: ${filePath}`,
        'ENOENT',
      )
    },
    readdir: async () => [],
    mkdir: async () => undefined,
    realpath: async (filePath: PathLike) => String(filePath),
    unlink: async () => undefined,
    writeFile: async () => undefined,
  } as unknown as CodebuffFileSystem
}

function cancelledReadOutput(
  paths: string[],
): Awaited<ReturnType<typeof readImages>> {
  return [
    {
      type: 'json',
      value: {
        images: paths.map((path) => ({
          path,
          status: 'error',
          message: 'Image read cancelled.',
        })),
      },
    },
  ]
}

describe('readImages', () => {
  test('does no filesystem work for a pre-aborted signal', async () => {
    const paths = ['first.png', 'second.png']
    const disk = createMockFs({})
    const probes: string[] = []
    disk.realpath = (async (file: PathLike) => {
      probes.push(String(file))
      return String(file)
    }) as typeof disk.realpath
    const output = await readImages({
      paths,
      cwd: '/project',
      fs: disk,
      signal: AbortSignal.abort(),
    })
    expect(probes).toEqual([])
    expect(output).toEqual(cancelledReadOutput(paths))
  })

  test.each(['realpath', 'stat', 'readFile'] as const)(
    'does not continue the pipeline or attach media after cancellation during %s',
    async (stopAt) => {
      const file = '/project/current.png'
      const disk = createMockFs({ [file]: Buffer.from([0x89, 0x50, 0xff]) })
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const probes: string[] = []
      const wrap =
        <T>(name: string, work: (path: PathLike) => Promise<T>) =>
        async (requested: PathLike) => {
          if (String(requested) === file) {
            probes.push(name)
            if (name === stopAt) {
              entered.resolve()
              await release.promise
            }
          }
          return work(requested)
        }
      const controller = new AbortController()
      const paths = ['current.png']
      const pending = readImages({
        paths,
        cwd: '/project',
        signal: controller.signal,
        fs: {
          ...disk,
          realpath: wrap('realpath', disk.realpath) as typeof disk.realpath,
          stat: wrap('stat', disk.stat) as typeof disk.stat,
          readFile: wrap('readFile', disk.readFile) as typeof disk.readFile,
        },
      })
      await entered.promise
      controller.abort()
      release.resolve()
      const stages = ['realpath', 'stat', 'readFile']
      expect(await pending).toEqual(cancelledReadOutput(paths))
      expect(probes).toEqual(stages.slice(0, stages.indexOf(stopAt) + 1))
    },
  )

  test.each(['finish', 'abort'] as const)(
    'bounds active reads and preserves output order when asked to %s',
    async (mode) => {
      const paths = Array.from(
        { length: 12 },
        (_, index) => `image-${index}.png`,
      )
      const originals = paths.map((_, index) =>
        Buffer.from([0x89, index, 0xff]),
      )
      const disk = createMockFs(
        Object.fromEntries(
          paths.map((file, index) => [`/project/${file}`, originals[index]!]),
        ),
      )
      const readFile = disk.readFile
      const releaseFirst = Promise.withResolvers<void>()
      const releaseOthers = Promise.withResolvers<void>()
      const releaseLater = Promise.withResolvers<void>()
      const reachedLimit = Promise.withResolvers<void>()
      const secondEnded = Promise.withResolvers<void>()
      const laterStarted = Promise.withResolvers<void>()
      let issued = 0
      let active = 0
      let peak = 0
      disk.readFile = (async (file: PathLike) => {
        const index = paths.indexOf(path.basename(String(file)))
        peak = Math.max(peak, ++active)
        if (++issued === 4) reachedLimit.resolve()
        try {
          if (index === 0) await releaseFirst.promise
          else if (index < 4) await releaseOthers.promise
          else if (mode === 'abort') {
            laterStarted.resolve()
            await releaseLater.promise
          }
          return await readFile(file)
        } finally {
          active--
          if (index === 1) secondEnded.resolve()
        }
      }) as typeof disk.readFile
      const controller = new AbortController()
      const pending = readImages({
        paths,
        cwd: '/project',
        fs: disk,
        signal: controller.signal,
      })
      await reachedLimit.promise
      // One read really does complete out of order.
      releaseOthers.resolve()
      await secondEnded.promise
      releaseFirst.resolve()
      if (mode === 'abort') {
        // Media from the first window has already passed its I/O barriers.
        await laterStarted.promise
        controller.abort()
      }
      releaseLater.resolve()
      const output = await pending
      expect(peak).toBe(4)
      if (mode === 'abort') {
        expect(issued).toBeLessThanOrEqual(8)
        expect(output).toEqual(cancelledReadOutput(paths))
      } else {
        expect(output[0]).toMatchObject({
          type: 'json',
          value: {
            images: paths.map((path) => ({ path, status: 'attached' })),
          },
        })
        expect(output.slice(1)).toEqual(
          originals.map((bytes) => ({
            type: 'media',
            data: bytes.toString('base64'),
            mediaType: 'image/png',
          })),
        )
      }
    },
  )
  test('returns metadata and media for supported images', async () => {
    const image = Buffer.from('fake-png-bytes')
    const output = await readImages({
      paths: ['screens/current.png'],
      cwd: '/project',
      fs: createMockFs({
        '/project/screens/current.png': image,
      }),
    })

    expect(output[0]).toEqual({
      type: 'json',
      value: {
        images: [
          {
            path: 'screens/current.png',
            status: 'attached',
            mediaType: 'image/png',
            sizeBytes: image.length,
            message: 'Image attached as original media.',
          },
        ],
      },
    })
    expect(output[1]).toEqual({
      type: 'media',
      data: image.toString('base64'),
      mediaType: 'image/png',
    })
  })

  test('applies the host file filter before attaching media', async () => {
    const output = await readImages({
      paths: ['screens/private.png'],
      cwd: '/project',
      fs: createMockFs({
        '/project/screens/private.png': Buffer.from('private-image'),
      }),
      fileFilter: () => ({ status: 'blocked' }),
    })

    expect(output).toHaveLength(1)
    expect(output[0]).toMatchObject({
      type: 'json',
      value: {
        images: [
          {
            path: 'screens/private.png',
            status: 'error',
            message: FILE_READ_STATUS.IGNORED,
          },
        ],
      },
    })
  })

  test('preserves large screenshots as original media when under file limit', async () => {
    const image = Buffer.alloc(2_291_770, 1)
    const output = await readImages({
      paths: ['screens/current.png'],
      cwd: '/project',
      fs: createMockFs({
        '/project/screens/current.png': image,
      }),
    })

    expect(output[0].type).toBe('json')
    if (output[0].type !== 'json') throw new Error('Expected JSON output')
    expect(output[0].value.images[0]).toEqual({
      path: 'screens/current.png',
      status: 'attached',
      mediaType: 'image/png',
      sizeBytes: image.length,
      message: 'Image attached as original media.',
    })

    const media = output[1]
    expect(media.type).toBe('media')
    if (media.type !== 'media') throw new Error('Expected media output')
    expect(media.mediaType).toBe('image/png')
    expect(media.data).toBe(image.toString('base64'))
  })

  test('rejects in-project symlinks pointing outside the project root', async () => {
    if (!outsideRootsUsable()) return
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'readimg-root-'))
    // The symlink TARGET must sit outside the OS temp roots too, or the
    // widened temp exception would legitimately admit this read and the
    // escape refusal would never fire.
    const tmpOutside = makeOutsideRoot('readimg-out-')
    try {
      const projectRoot = fs.realpathSync(tmpRoot)
      const outsideDir = fs.realpathSync(tmpOutside)
      const secret = path.join(outsideDir, 'secret.png')
      fs.writeFileSync(secret, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const linkPath = path.join(projectRoot, 'leak.png')
      fs.symlinkSync(secret, linkPath)

      const output = await readImages({
        paths: ['leak.png'],
        cwd: projectRoot,
        fs: fs.promises,
      })

      expect(output).toHaveLength(1)
      expect(output[0].type).toBe('json')
      if (output[0].type !== 'json') throw new Error('Expected JSON output')
      const entry = output[0].value.images[0]
      expect(entry.status).toBe('error')
      expect(entry.message).toMatch(/outside the project|OUTSIDE_PROJECT/i)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
      fs.rmSync(tmpOutside, { recursive: true, force: true })
    }
  })

  test('reports unsupported formats without media output', async () => {
    const output = await readImages({
      paths: ['screens/current.txt'],
      cwd: '/project',
      fs: createMockFs({
        '/project/screens/current.txt': Buffer.from('not an image'),
      }),
    })

    expect(output).toHaveLength(1)
    expect(output[0].type).toBe('json')
    if (output[0].type !== 'json') throw new Error('Expected JSON output')
    expect(output[0].value.images[0]).toMatchObject({
      path: 'screens/current.txt',
      status: 'error',
    })
  })
})

describe('readImages — allowlisted external read roots', () => {
  // Synthetic absolute root: every filesystem call in these cases goes through
  // the mock filesystem, and the name deliberately avoids the `openbuff-`
  // owned-temp patterns so an allow here can only come from the external read
  // allowlist — i.e. the readableRoots support read_image documents.
  const externalRoot = path.resolve('/external-read-root')
  const externalImage = path.join(externalRoot, 'notes.png')
  const externalPrivateKeyImage = path.join(externalRoot, 'id_rsa.png')

  beforeEach(() => {
    resetExternalReadRootsForTesting()
  })

  afterEach(() => {
    // The registry is module state: reset unconditionally so no later test
    // inherits an open external read boundary.
    resetExternalReadRootsForTesting()
  })

  test('attaches an image inside an allowlisted root', async () => {
    configureExternalReadRoots([externalRoot])
    const image = Buffer.from('external-png-bytes')

    const output = await readImages({
      paths: [externalImage],
      cwd: '/project',
      fs: createMockFs({ [externalImage]: image }),
    })

    // Regression guard: read_image used to re-check the resolved realpath
    // against the project root, which rejected every external-read resolution
    // with OUTSIDE_PROJECT even though the resolver had already contained it
    // inside the allowlisted root.
    expect(output[0]).toEqual({
      type: 'json',
      value: {
        images: [
          {
            path: externalImage,
            status: 'attached',
            mediaType: 'image/png',
            sizeBytes: image.length,
            message: 'Image attached as original media.',
          },
        ],
      },
    })
    expect(output[1]).toEqual({
      type: 'media',
      data: image.toString('base64'),
      mediaType: 'image/png',
    })
  })

  test('refuses the same image while the registry is unconfigured', async () => {
    // No configureExternalReadRoots call: the default posture is closed, so the
    // allow above is attributable to the allowlist rather than to paths outside
    // the project having become generally readable.
    const output = await readImages({
      paths: [externalImage],
      cwd: '/project',
      fs: createMockFs({ [externalImage]: Buffer.from('external-png-bytes') }),
    })

    expect(output).toHaveLength(1)
    expect(output[0].type).toBe('json')
    if (output[0].type !== 'json') throw new Error('Expected JSON output')
    expect(output[0].value.images[0]).toEqual({
      path: externalImage,
      status: 'error',
      message: FILE_READ_STATUS.OUTSIDE_PROJECT,
    })
  })

  test('refuses a sensitive basename inside an allowlisted root', async () => {
    configureExternalReadRoots([externalRoot])

    const output = await readImages({
      paths: [externalPrivateKeyImage],
      cwd: '/project',
      fs: createMockFs({
        [externalPrivateKeyImage]: Buffer.from('private-key-bytes'),
      }),
      // An allow-everything host filter proves the refusal comes from the
      // resolver's fail-closed mandatory-sensitive check (which returns no
      // resolution at all, hence OUTSIDE_PROJECT), not from host policy.
      fileFilter: () => ({ status: 'allow' }),
    })

    expect(output).toHaveLength(1)
    expect(output[0].type).toBe('json')
    if (output[0].type !== 'json') throw new Error('Expected JSON output')
    expect(output[0].value.images[0]).toEqual({
      path: externalPrivateKeyImage,
      status: 'error',
      message: FILE_READ_STATUS.OUTSIDE_PROJECT,
    })
  })

  test('stats and reads only the resolver-validated operationPath, never a second realpath (TOCTOU)', async () => {
    configureExternalReadRoots([externalRoot])
    // Chained realpath: the caller path dereferences to the target the resolver
    // validates and returns as `operationPath`, and THAT target dereferences
    // again to a redirect. So any second, unvalidated `fs.realpath` in the
    // handler would silently move the stat/read to `redirectTarget` — the
    // TOCTOU window this test pins closed. Only the resolver's single validated
    // dereference may be touched.
    const validatedImage = path.join(externalRoot, 'notes-real.png')
    const redirectTarget = path.resolve(
      '/external-read-secrets/credentials.json',
    )
    const realpathRedirects: Record<string, string> = {
      [externalImage]: validatedImage,
      [validatedImage]: redirectTarget,
    }
    const image = Buffer.from('validated-png-bytes')
    const files: Record<string, Buffer> = {
      [validatedImage]: image,
      // Registered so a redirected read would SUCCEED (and be observable in the
      // output) rather than failing for an unrelated ENOENT reason.
      [redirectTarget]: Buffer.from('redirected-secret-bytes'),
    }
    const statCalls: string[] = []
    const readFileCalls: string[] = []
    const injectedFs = {
      // `realpath` is the minimum member the read-only resolver calls.
      realpath: async (filePath: PathLike) =>
        realpathRedirects[String(filePath)] ?? String(filePath),
      stat: async (filePath: PathLike) => {
        statCalls.push(String(filePath))
        const file = files[String(filePath)]
        if (!file) {
          throw createNodeError(
            `ENOENT: no such file or directory: ${filePath}`,
            'ENOENT',
          )
        }
        return {
          size: file.length,
          isDirectory: () => false,
          isFile: () => true,
          atimeMs: Date.now(),
          mtimeMs: Date.now(),
        }
      },
      readFile: async (filePath: PathLike) => {
        readFileCalls.push(String(filePath))
        const file = files[String(filePath)]
        if (!file) {
          throw createNodeError(
            `ENOENT: no such file or directory: ${filePath}`,
            'ENOENT',
          )
        }
        return file
      },
      readdir: async () => [],
      mkdir: async () => undefined,
      unlink: async () => undefined,
      writeFile: async () => undefined,
    } as unknown as CodebuffFileSystem

    const output = await readImages({
      paths: [externalImage],
      cwd: '/project',
      fs: injectedFs,
    })

    // Exactly the resolver's validated operationPath is stat'd and read...
    expect(statCalls).toEqual([validatedImage])
    expect(readFileCalls).toEqual([validatedImage])
    // ...and the redirect target is never touched.
    expect(statCalls).not.toContain(redirectTarget)
    expect(readFileCalls).not.toContain(redirectTarget)

    // The attached bytes come from the validated path, not the redirect.
    expect(output[0]).toEqual({
      type: 'json',
      value: {
        images: [
          {
            path: externalImage,
            status: 'attached',
            mediaType: 'image/png',
            sizeBytes: image.length,
            message: 'Image attached as original media.',
          },
        ],
      },
    })
    expect(output[1]).toEqual({
      type: 'media',
      data: image.toString('base64'),
      mediaType: 'image/png',
    })
  })

  test('applies a host fileFilter to the external-read policy alias', async () => {
    configureExternalReadRoots([externalRoot])
    // external-read results carry an ABSOLUTE relativePath, so without the
    // scoped alias a host filter written against project-relative globs would
    // silently stop applying — a fail-open.
    const blockedAliases: string[] = []

    const output = await readImages({
      paths: [externalImage],
      cwd: '/project',
      fs: createMockFs({ [externalImage]: Buffer.from('external-png-bytes') }),
      fileFilter: (candidate) => {
        if (candidate === 'external-read/notes.png') {
          blockedAliases.push(candidate)
          return { status: 'blocked' }
        }
        return { status: 'allow' }
      },
    })

    expect(blockedAliases).toEqual(['external-read/notes.png'])
    expect(output).toHaveLength(1)
    expect(output[0].type).toBe('json')
    if (output[0].type !== 'json') throw new Error('Expected JSON output')
    expect(output[0].value.images[0]).toEqual({
      path: externalImage,
      status: 'error',
      message: FILE_READ_STATUS.IGNORED,
    })
  })
})
