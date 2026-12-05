import { get as getBlob, list } from '@vercel/blob'

const SUPPORTED_CONTEXT_EXTENSIONS = ['.md', '.mdx', '.txt']
const MAX_FILES_TO_READ = 25
const MAX_MATCHES = 5
const MAX_CHUNK_LENGTH = 1600
const MAX_EXCERPT_LENGTH = 1200
const MAX_TOTAL_CONTENT_LENGTH = 6000
export const MAX_AMA_CONTEXT_BLOB_BYTES = 512 * 1024
export const AMA_CONTEXT_CACHE_TTL_MS = 60_000

const STOP_WORDS = new Set([
  'about',
  'after',
  'also',
  'and',
  'are',
  'can',
  'did',
  'does',
  'for',
  'from',
  'have',
  'how',
  'into',
  'jonathan',
  'personal',
  'segov',
  'segovia',
  'that',
  'the',
  'their',
  'this',
  'was',
  'were',
  'what',
  'when',
  'where',
  'which',
  'with',
  'work',
  'you',
  'your',
])

const SHORT_TECHNICAL_TERMS = new Set([
  'ai',
  'cd',
  'ci',
  'c#',
  'db',
  'f#',
  'go',
  'js',
  'ml',
  'os',
  'qa',
  'ts',
  'ui',
  'ux',
])

export const AMA_CONTEXT_UNAVAILABLE_MESSAGE =
  'Additional AMA context is unavailable right now. For accurate details, please use the Career and Projects pages on this site.'

type AmaContextSource =
  | 'blob'
  | 'list_failed'
  | 'no_supported_files'
  | 'blob_fetch_failed'
  | 'empty_files'
  | 'no_matches'

export interface AmaContextMatch {
  pathname: string
  uploadedAt: string
  size: number
  score: number
  excerpt: string
}

export interface AmaContextSearchResult {
  available: boolean
  source: AmaContextSource
  query: string
  matches: AmaContextMatch[]
  content: string
}

interface ContextBlobMetadata {
  pathname: string
  uploadedAt: Date
  size: number
  etag?: string
}

interface ReadableContextBlob extends ContextBlobMetadata {
  content: string
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

const listCache = new Map<string, CacheEntry<ContextBlobMetadata[]>>()
const blobCache = new Map<string, CacheEntry<ReadableContextBlob | null>>()

export function clearAmaContextCache(): void {
  listCache.clear()
  blobCache.clear()
}

function getCachedValue<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key)
  if (!entry) {
    return undefined
  }

  if (entry.expiresAt <= Date.now()) {
    cache.delete(key)
    return undefined
  }

  return entry.value
}

function setCachedValue<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): void {
  cache.set(key, {
    value,
    expiresAt: Date.now() + AMA_CONTEXT_CACHE_TTL_MS,
  })
}

function getBlobCacheKey(blob: ContextBlobMetadata): string {
  const version = blob.etag ?? `${blob.uploadedAt.toISOString()}:${blob.size}`
  return `${blob.pathname}:${version}`
}

function getSanitizedErrorInfo(error: unknown): { errorName: string; errorCode: string | null } {
  const errorName = error instanceof Error && error.name ? error.name : 'UnknownError'
  const rawCode =
    error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  const errorCode = typeof rawCode === 'string' && rawCode ? rawCode : null
  return { errorName, errorCode }
}

async function readStreamWithinLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ text: string; byteLength: number } | { exceeded: true; byteLength: number }> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  let text = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }

      const chunkBytes =
        typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : value.byteLength
      totalBytes += chunkBytes
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { exceeded: true, byteLength: totalBytes }
      }

      text += typeof value === 'string' ? value : decoder.decode(value, { stream: true })
    }

    text += decoder.decode()
    const decodedBytes = Buffer.byteLength(text, 'utf8')
    if (decodedBytes > maxBytes) {
      return { exceeded: true, byteLength: decodedBytes }
    }

    return { text, byteLength: Math.max(totalBytes, decodedBytes) }
  } finally {
    reader.releaseLock()
  }
}

interface ScoredContextChunk {
  pathname: string
  uploadedAt: Date
  size: number
  score: number
  excerpt: string
}

function unavailable(source: AmaContextSource, query: string): AmaContextSearchResult {
  const content =
    source === 'no_matches'
      ? 'No matching AMA context was found for that question.'
      : AMA_CONTEXT_UNAVAILABLE_MESSAGE

  return {
    available: false,
    source,
    query,
    matches: [],
    content,
  }
}

function isSupportedContextBlob(pathname: string, prefix: string): boolean {
  if (!pathname.startsWith(prefix)) {
    return false
  }

  const relativePath = pathname.slice(prefix.length)
  if (!relativePath) {
    return false
  }

  return SUPPORTED_CONTEXT_EXTENSIONS.some((extension) =>
    relativePath.toLowerCase().endsWith(extension),
  )
}

async function listContextBlobs(prefix: string): Promise<ContextBlobMetadata[] | null> {
  const cached = getCachedValue(listCache, prefix)
  if (cached !== undefined) {
    return cached
  }

  try {
    const blobs: ContextBlobMetadata[] = []
    let cursor: string | undefined
    let truncated = false

    do {
      const result = await list({ prefix, cursor })

      for (const blob of result.blobs) {
        if (isSupportedContextBlob(blob.pathname, prefix)) {
          if (blobs.length >= MAX_FILES_TO_READ) {
            truncated = true
            break
          }

          blobs.push({
            pathname: blob.pathname,
            uploadedAt: blob.uploadedAt,
            size: blob.size,
            etag: blob.etag,
          })
        }
      }

      if (truncated) {
        break
      }

      if (blobs.length >= MAX_FILES_TO_READ) {
        if (result.hasMore) {
          truncated = true
        }
        break
      }

      if (!result.hasMore) {
        break
      }

      cursor = result.cursor
    } while (cursor)

    if (truncated) {
      console.warn(
        JSON.stringify({
          event: 'ama_context_list_truncated',
          prefix,
          maxFiles: MAX_FILES_TO_READ,
        }),
      )
    }

    const cappedBlobs = blobs.slice(0, MAX_FILES_TO_READ)
    setCachedValue(listCache, prefix, cappedBlobs)
    return cappedBlobs
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'ama_context_list_failed',
        prefix,
        ...getSanitizedErrorInfo(error),
      }),
    )
    return null
  }
}

async function readContextBlob(
  blob: ContextBlobMetadata,
  prefix: string,
): Promise<ReadableContextBlob | null> {
  const cacheKey = getBlobCacheKey(blob)
  const cached = getCachedValue(blobCache, cacheKey)
  if (cached !== undefined) {
    return cached
  }

  if (blob.size > MAX_AMA_CONTEXT_BLOB_BYTES) {
    console.warn(
      JSON.stringify({
        event: 'ama_context_blob_skipped_too_large',
        prefix,
        sizeBytes: blob.size,
        maxBytes: MAX_AMA_CONTEXT_BLOB_BYTES,
      }),
    )
    setCachedValue(blobCache, cacheKey, null)
    return null
  }

  const blobResult = await getBlob(blob.pathname, { access: 'private', useCache: false })
  if (!blobResult || blobResult.statusCode === 304 || !blobResult.stream) {
    return null
  }

  const reportedSize = blobResult.blob?.size
  if (typeof reportedSize === 'number' && reportedSize > MAX_AMA_CONTEXT_BLOB_BYTES) {
    await blobResult.stream.cancel().catch(() => undefined)
    console.warn(
      JSON.stringify({
        event: 'ama_context_blob_skipped_too_large',
        prefix,
        sizeBytes: reportedSize,
        maxBytes: MAX_AMA_CONTEXT_BLOB_BYTES,
      }),
    )
    setCachedValue(blobCache, cacheKey, null)
    return null
  }

  const readResult = await readStreamWithinLimit(blobResult.stream, MAX_AMA_CONTEXT_BLOB_BYTES)
  if ('exceeded' in readResult) {
    console.warn(
      JSON.stringify({
        event: 'ama_context_blob_skipped_too_large',
        prefix,
        sizeBytes: readResult.byteLength,
        maxBytes: MAX_AMA_CONTEXT_BLOB_BYTES,
      }),
    )
    setCachedValue(blobCache, cacheKey, null)
    return null
  }

  const content = readResult.text.trim()
  if (!content) {
    return null
  }

  const readableBlob: ReadableContextBlob = {
    ...blob,
    content,
  }
  setCachedValue(blobCache, cacheKey, readableBlob)
  return readableBlob
}

function getSearchTerms(query: string): string[] {
  const rawTerms = query
    .toLowerCase()
    .match(/[a-z0-9+#]+/g)
    ?.filter((term) => {
      if (STOP_WORDS.has(term)) {
        return false
      }
      if (term.length >= 3) {
        return true
      }
      return SHORT_TECHNICAL_TERMS.has(term)
    })

  const terms = rawTerms ?? []
  return Array.from(new Set(terms))
}

function countOccurrences(text: string, term: string): number {
  const escapedTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const regex = new RegExp(`(?<![a-z0-9])${escapedTerm}(?![a-z0-9])`, 'g')
  return text.match(regex)?.length ?? 0
}

function getChunkScore(chunk: string, pathname: string, terms: string[]): number {
  if (terms.length === 0) {
    return 0
  }

  const normalizedChunk = chunk.toLowerCase()
  const normalizedPathname = pathname.toLowerCase()
  let chunkMatches = 0
  let pathMatches = 0

  for (const term of terms) {
    chunkMatches += countOccurrences(normalizedChunk, term)
    pathMatches += countOccurrences(normalizedPathname, term)
  }

  if (chunkMatches === 0) {
    return 0
  }

  return chunkMatches + pathMatches * 2
}

function splitLongText(text: string): string[] {
  const chunks: string[] = []

  for (let start = 0; start < text.length; start += MAX_CHUNK_LENGTH) {
    chunks.push(text.slice(start, start + MAX_CHUNK_LENGTH).trim())
  }

  return chunks.filter(Boolean)
}

function chunkContent(content: string): string[] {
  if (content.length <= MAX_CHUNK_LENGTH) {
    return [content]
  }

  const chunks: string[] = []
  let currentChunk = ''

  for (const paragraph of content.split(/\n{2,}/)) {
    const trimmedParagraph = paragraph.trim()
    if (!trimmedParagraph) {
      continue
    }

    if (trimmedParagraph.length > MAX_CHUNK_LENGTH) {
      if (currentChunk) {
        chunks.push(currentChunk)
        currentChunk = ''
      }

      chunks.push(...splitLongText(trimmedParagraph))
      continue
    }

    const nextChunk = currentChunk ? `${currentChunk}\n\n${trimmedParagraph}` : trimmedParagraph
    if (nextChunk.length > MAX_CHUNK_LENGTH) {
      chunks.push(currentChunk)
      currentChunk = trimmedParagraph
    } else {
      currentChunk = nextChunk
    }
  }

  if (currentChunk) {
    chunks.push(currentChunk)
  }

  return chunks
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text
  }

  return `${text.slice(0, maxLength).trimEnd()}...`
}

function scoreContextBlobs(blobs: ReadableContextBlob[], terms: string[]): AmaContextMatch[] {
  const scoredChunks: ScoredContextChunk[] = []

  for (const blob of blobs) {
    for (const chunk of chunkContent(blob.content)) {
      const score = getChunkScore(chunk, blob.pathname, terms)
      if (score > 0) {
        scoredChunks.push({
          pathname: blob.pathname,
          uploadedAt: blob.uploadedAt,
          size: blob.size,
          score,
          excerpt: truncateText(chunk, MAX_EXCERPT_LENGTH),
        })
      }
    }
  }

  return scoredChunks
    .sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score
      }

      return a.pathname.localeCompare(b.pathname)
    })
    .slice(0, MAX_MATCHES)
    .map((match) => ({
      pathname: match.pathname,
      uploadedAt: match.uploadedAt.toISOString(),
      size: match.size,
      score: match.score,
      excerpt: match.excerpt,
    }))
}

function buildContent(matches: AmaContextMatch[]): string {
  let content = matches
    .map((match, index) => {
      return [`Source ${index + 1}: ${match.pathname}`, match.excerpt].join('\n')
    })
    .join('\n\n')

  content = truncateText(content, MAX_TOTAL_CONTENT_LENGTH)
  return content
}

export const WORK_CONTEXT_PREFIX = 'work/'
export const PERSONAL_CONTEXT_PREFIX = 'personal/'

export function searchWorkContextFromBlob(query: string): Promise<AmaContextSearchResult> {
  return searchContextFromBlob(WORK_CONTEXT_PREFIX, query)
}

export function searchPersonalContextFromBlob(query: string): Promise<AmaContextSearchResult> {
  return searchContextFromBlob(PERSONAL_CONTEXT_PREFIX, query)
}

async function searchContextFromBlob(
  prefix: string,
  query: string,
): Promise<AmaContextSearchResult> {
  const trimmedQuery = query.trim()

  const blobs = await listContextBlobs(prefix)
  if (!blobs) {
    return unavailable('list_failed', trimmedQuery)
  }

  if (blobs.length === 0) {
    return unavailable('no_supported_files', trimmedQuery)
  }

  let fetchFailures = 0
  const readableBlobs = (
    await Promise.all(
      blobs.map(async (blob) => {
        try {
          return await readContextBlob(blob, prefix)
        } catch (error) {
          fetchFailures += 1
          console.error(
            JSON.stringify({
              event: 'ama_context_blob_fetch_failed',
              prefix,
              ...getSanitizedErrorInfo(error),
            }),
          )
          return null
        }
      }),
    )
  ).filter((readableBlob): readableBlob is ReadableContextBlob => readableBlob !== null)

  if (readableBlobs.length === 0) {
    return unavailable(fetchFailures > 0 ? 'blob_fetch_failed' : 'empty_files', trimmedQuery)
  }

  const matches = scoreContextBlobs(readableBlobs, getSearchTerms(trimmedQuery))
  if (matches.length === 0) {
    return unavailable('no_matches', trimmedQuery)
  }

  return {
    available: true,
    source: 'blob',
    query: trimmedQuery,
    matches,
    content: buildContent(matches),
  }
}
