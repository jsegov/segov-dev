import { cache } from 'react'
import matter from 'gray-matter'
import { get as getBlob, list } from '@vercel/blob'

const DEFAULT_COVER_IMAGE = '/placeholder.svg?height=600&width=800'
const VALID_BLOG_SLUG_PATTERN = /^[a-zA-Z0-9_-]+$/
export const MAX_BLOG_POST_BLOB_BYTES = 2 * 1024 * 1024

let hasWarnedMissingBlogPrefix = false

export function resetBlogPrefixWarningForTests(): void {
  hasWarnedMissingBlogPrefix = false
}

export interface BlogPost {
  title: string
  slug: string
  publishedDate: string
  excerpt: string
  coverImage: {
    url: string
  }
  content: string
}

function normalizeBlogPrefix(prefix: string | undefined): string | null {
  const trimmedPrefix = prefix?.trim()
  if (!trimmedPrefix) {
    return null
  }

  return trimmedPrefix.endsWith('/') ? trimmedPrefix : `${trimmedPrefix}/`
}

function getBlogPrefix(): string | null {
  const prefix = normalizeBlogPrefix(process.env.BLOB_BLOG_PREFIX)
  if (!prefix) {
    if (!hasWarnedMissingBlogPrefix) {
      hasWarnedMissingBlogPrefix = true
      console.warn(
        JSON.stringify({
          event: 'blog_prefix_unset',
          message: 'BLOB_BLOG_PREFIX is not set; skipping blog content reads.',
        }),
      )
    }
    return null
  }

  return prefix
}

function isValidBlogSlug(slug: string): boolean {
  return VALID_BLOG_SLUG_PATTERN.test(slug)
}

function isDirectChildMarkdownBlob(pathname: string, prefix: string): boolean {
  if (!pathname.startsWith(prefix)) {
    return false
  }

  const relativePath = pathname.slice(prefix.length)
  if (!relativePath || relativePath.includes('/') || !relativePath.endsWith('.md')) {
    return false
  }

  return isValidBlogSlug(relativePath.slice(0, -3))
}

function getSlugFromPathname(pathname: string): string {
  const fileName = pathname.split('/').pop() ?? ''
  return fileName.replace(/\.md$/, '')
}

function getFrontmatterString(value: unknown, fallback: string): string {
  if (typeof value !== 'string') {
    return fallback
  }

  const trimmedValue = value.trim()
  return trimmedValue || fallback
}

function getPublishedDate(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString()
  }

  if (typeof value !== 'string') {
    return null
  }

  const trimmedValue = value.trim()
  if (!trimmedValue || Number.isNaN(new Date(trimmedValue).getTime())) {
    return null
  }

  return trimmedValue
}

function parseBlogPost(pathname: string, fileContents: string): BlogPost | null {
  const { data: frontmatter, content } = matter(fileContents)
  const publishedDate = getPublishedDate(frontmatter.publishedDate)
  if (!publishedDate) {
    return null
  }

  return {
    title: getFrontmatterString(frontmatter.title, 'Untitled Post'),
    slug: getSlugFromPathname(pathname),
    publishedDate,
    excerpt: getFrontmatterString(frontmatter.excerpt, 'No excerpt available'),
    coverImage: {
      url: getFrontmatterString(frontmatter.coverImage, DEFAULT_COVER_IMAGE),
    },
    content,
  }
}

function isBlobNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.name === 'BlobNotFoundError'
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

async function readPrivateBlobText(pathname: string): Promise<string | null> {
  let blobResult: Awaited<ReturnType<typeof getBlob>>
  try {
    blobResult = await getBlob(pathname, { access: 'private', useCache: false })
  } catch (error) {
    if (isBlobNotFoundError(error)) {
      return null
    }
    throw error
  }

  if (!blobResult || blobResult.statusCode === 304 || !blobResult.stream) {
    return null
  }

  const reportedSize = blobResult.blob?.size
  if (typeof reportedSize === 'number' && reportedSize > MAX_BLOG_POST_BLOB_BYTES) {
    await blobResult.stream.cancel().catch(() => undefined)
    console.warn(
      JSON.stringify({
        event: 'blog_post_blob_too_large',
        pathname,
        sizeBytes: reportedSize,
        maxBytes: MAX_BLOG_POST_BLOB_BYTES,
      }),
    )
    return null
  }

  const readResult = await readStreamWithinLimit(blobResult.stream, MAX_BLOG_POST_BLOB_BYTES)
  if ('exceeded' in readResult) {
    console.warn(
      JSON.stringify({
        event: 'blog_post_blob_too_large',
        pathname,
        sizeBytes: readResult.byteLength,
        maxBytes: MAX_BLOG_POST_BLOB_BYTES,
      }),
    )
    return null
  }

  return readResult.text.trim() ? readResult.text : null
}

async function fetchBlogPostFromPathname(pathname: string): Promise<BlogPost | null> {
  const fileContents = await readPrivateBlobText(pathname)
  if (!fileContents) {
    return null
  }

  try {
    return parseBlogPost(pathname, fileContents)
  } catch (error) {
    console.error(`Error parsing blog post blob "${pathname}"`, error)
    return null
  }
}

async function listBlogPostPathnames(prefix: string): Promise<string[]> {
  const pathnames: string[] = []
  let cursor: string | undefined

  do {
    const result = await list({ prefix, cursor })

    for (const blob of result.blobs) {
      if (isDirectChildMarkdownBlob(blob.pathname, prefix)) {
        pathnames.push(blob.pathname)
      }
    }

    cursor = result.cursor

    if (!result.hasMore) {
      break
    }
  } while (cursor)

  return pathnames
}

function isBlogPost(post: BlogPost | null): post is BlogPost {
  return post !== null
}

async function getValidatedBlogPosts(prefix: string): Promise<BlogPost[]> {
  const pathnames = await listBlogPostPathnames(prefix)
  const posts = await Promise.all(pathnames.map((pathname) => fetchBlogPostFromPathname(pathname)))

  return posts.filter(isBlogPost).sort((a, b) => {
    return new Date(b.publishedDate).getTime() - new Date(a.publishedDate).getTime()
  })
}

export async function getBlogPosts(): Promise<BlogPost[]> {
  const prefix = getBlogPrefix()
  if (!prefix) {
    return []
  }

  return getValidatedBlogPosts(prefix)
}

export const getBlogPostBySlug = cache(async (slug: string): Promise<BlogPost | null> => {
  const trimmedSlug = slug.trim()
  if (!isValidBlogSlug(trimmedSlug)) {
    return null
  }

  const prefix = getBlogPrefix()
  if (!prefix) {
    return null
  }

  return fetchBlogPostFromPathname(`${prefix}${trimmedSlug}.md`)
})

export async function getAllBlogSlugs(): Promise<string[]> {
  const prefix = getBlogPrefix()
  if (!prefix) {
    return []
  }

  const pathnames = await listBlogPostPathnames(prefix)
  return pathnames.map(getSlugFromPathname)
}
