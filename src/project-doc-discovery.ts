import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, posix, relative, resolve, sep } from 'node:path'
import type {
  HindsightKnowledgeDocumentResponse,
  HindsightKnowledgeIngestItem
} from './hindsight-types.js'
import type { ProjectDocSource } from './memory-provider-spi.js'

export const HASH_TAG_PREFIX = 'sha256:'

export function contentSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function diffKnowledgeDocs(
  sources: readonly ProjectDocSource[],
  remoteDocuments: readonly HindsightKnowledgeDocumentResponse[]
): {
  skippedIds: string[]
  toIngest: { source: ProjectDocSource; hash: string }[]
  items: HindsightKnowledgeIngestItem[]
} {
  const remoteHashes = new Map<string, string>()
  for (const doc of remoteDocuments) {
    const hashTag = (doc.tags ?? []).find((t) => t.startsWith(HASH_TAG_PREFIX))
    if (hashTag) {
      remoteHashes.set(doc.document_id, hashTag.slice(HASH_TAG_PREFIX.length))
    }
  }
  const skippedIds: string[] = []
  const toIngest: { source: ProjectDocSource; hash: string }[] = []
  for (const source of sources) {
    const hash = contentSha256(source.content)
    const existingHash = remoteHashes.get(source.documentId)
    if (existingHash === hash) {
      skippedIds.push(source.documentId)
    } else {
      toIngest.push({ source, hash })
    }
  }
  const items: HindsightKnowledgeIngestItem[] = toIngest.map(({ source, hash }) => {
    const baseTags = (source.tags ?? []).filter((t) => !t.startsWith(HASH_TAG_PREFIX))
    return {
      document_id: source.documentId,
      text: source.content,
      filename: source.filename ?? `${source.documentId}.md`,
      tags: [...baseTags, `${HASH_TAG_PREFIX}${hash}`],
      ...(source.strategy ? { strategy: source.strategy } : {})
    }
  })
  return { skippedIds, toIngest, items }
}

const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'out', 'dist', '.next', 'build', 'target'])
const MAX_SCAN_DOCS = 200
const MAX_DOC_BYTES = 256 * 1024

function toPosixRelative(rootDir: string, fullPath: string): string {
  return relative(rootDir, fullPath).split(sep).join(posix.sep)
}

function isInsideRoot(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`)
}

async function readSafeDocFile(
  rootDir: string,
  fullPath: string
): Promise<ProjectDocSource | null> {
  const realRoot = await realpath(rootDir).catch(() => resolve(rootDir))
  const realTarget = await realpath(fullPath).catch(() => null)
  if (!realTarget || !isInsideRoot(realRoot, realTarget)) {
    return null
  }
  const info = await stat(realTarget).catch(() => null)
  if (!info || !info.isFile() || info.size === 0 || info.size > MAX_DOC_BYTES) {
    return null
  }
  const content = await readFile(realTarget, 'utf8').catch(() => '')
  if (!content.trim()) {
    return null
  }
  const relPath = toPosixRelative(realRoot, realTarget)
  return {
    documentId: relPath,
    filename: relPath,
    content
  }
}

async function collectMarkdownFilesUnder(
  dir: string,
  depth: number,
  maxDepth: number,
  out: string[]
): Promise<void> {
  if (out.length >= MAX_SCAN_DOCS || depth > maxDepth) {
    return
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (out.length >= MAX_SCAN_DOCS) {
      break
    }
    if (entry.name.startsWith('.') && entry.name !== '.orca') {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_SCAN_DIRS.has(entry.name)) {
        await collectMarkdownFilesUnder(full, depth + 1, maxDepth, out)
      }
      continue
    }
    if (entry.isFile() && /\.(md|mdx)$/i.test(entry.name)) {
      out.push(full)
    }
  }
}

export async function discoverProjectDocSources(
  repoRoot: string,
  explicitPaths?: readonly string[]
): Promise<ProjectDocSource[]> {
  const candidateFiles: string[] = []
  if (explicitPaths && explicitPaths.length > 0) {
    for (const candidate of explicitPaths) {
      if (candidateFiles.length >= MAX_SCAN_DOCS) {
        break
      }
      candidateFiles.push(resolve(repoRoot, candidate))
    }
  } else {
    const rootEntries = await readdir(repoRoot, { withFileTypes: true }).catch(() => [])
    for (const entry of rootEntries) {
      if (candidateFiles.length >= MAX_SCAN_DOCS) {
        break
      }
      if (entry.isFile() && /\.(md|mdx)$/i.test(entry.name)) {
        candidateFiles.push(join(repoRoot, entry.name))
      }
    }
    await collectMarkdownFilesUnder(join(repoRoot, 'docs'), 0, 4, candidateFiles)
  }

  const seenIds = new Set<string>()
  const sources: ProjectDocSource[] = []
  for (const filePath of candidateFiles) {
    const source = await readSafeDocFile(repoRoot, filePath)
    if (!source || seenIds.has(source.documentId)) {
      continue
    }
    seenIds.add(source.documentId)
    sources.push(source)
  }
  return sources
}
