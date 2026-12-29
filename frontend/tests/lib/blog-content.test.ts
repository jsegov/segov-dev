import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { BlobNotFoundError, type get as getBlob } from '@vercel/blob'
import type * as VercelBlobModule from '@vercel/blob'
import { getAllBlogSlugs, getBlogPostBySlug, getBlogPosts } from '@/lib/blog-content'

const { getBlobMock, listBlobMock } = vi.hoisted(() => ({
  getBlobMock: vi.fn<typeof VercelBlobModule.get>(),
  listBlobMock: vi.fn<typeof VercelBlobModule.list>(),
}))

vi.mock('@vercel/blob', async (importOriginal) => {
  const actual = await importOriginal<typeof VercelBlobModule>()
  return {
    ...actual,
    get: getBlobMock,
    list: listBlobMock,
  }
})

const MAX_BLOG_POST_BLOB_BYTES = 2 * 1024 * 1024

const consoleErrorMock = vi.spyOn(console, 'error').mockImplementation(() => {})
const consoleWarnMock = vi.spyOn(console, 'warn').mockImplementation(() => {})

function createListBlob(pathname: string) {
  return {
    pathname,
    url: `https://blob.example/${pathname}`,
    downloadUrl: `https://blob.example/download/${pathname}`,
    size: 123,
    uploadedAt: new Date('2025-01-01T00:00:00.000Z'),
    etag: `${pathname}-etag`,
  }
}

describe('blog content backed by Vercel Blob', () => {
  beforeEach(() => {
    getBlobMock.mockReset()
    listBlobMock.mockReset()
    consoleErrorMock.mockClear()
    consoleWarnMock.mockClear()
    delete process.env.BLOB_BLOG_PREFIX
  })

  afterAll(() => {
    consoleErrorMock.mockRestore()
    consoleWarnMock.mockRestore()
  })

  it('lists paginated markdown posts, ignores nested files, and sorts by publishedDate', async () => {
    process.env.BLOB_BLOG_PREFIX = 'blog'

    listBlobMock
      .mockResolvedValueOnce({
        blobs: [
          createListBlob('blog/older-post.md'),
          createListBlob('blog/nested/skip-me.md'),
          createListBlob('blog/ignore.txt'),
        ],
        cursor: 'page-2',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        blobs: [createListBlob('blog/newer-post.md')],
        hasMore: false,
      })

    getBlobMock.mockImplementation(async (pathname) => {
      if (pathname === 'blog/older-post.md') {
        return {
          statusCode: 200,
          stream: new Response(`---
title: Older Post
slug: ignored-frontmatter-slug
publishedDate: 2024-01-01
excerpt: Older excerpt
coverImage: /older.png
---
Older body`).body,
        } as Awaited<ReturnType<typeof getBlob>>
      }

      if (pathname === 'blog/newer-post.md') {
        return {
          statusCode: 200,
          stream: new Response(`---
title: Newer Post
publishedDate: 2025-02-01
excerpt: Newer excerpt
---
Newer body`).body,
        } as Awaited<ReturnType<typeof getBlob>>
      }

      return null
    })

    const posts = await getBlogPosts()

    expect(listBlobMock).toHaveBeenNthCalledWith(1, { prefix: 'blog/', cursor: undefined })
    expect(listBlobMock).toHaveBeenNthCalledWith(2, { prefix: 'blog/', cursor: 'page-2' })
    expect(getBlobMock).toHaveBeenCalledTimes(2)
    expect(posts.map((post) => post.slug)).toEqual(['newer-post', 'older-post'])
    expect(posts[0]).toMatchObject({
      title: 'Newer Post',
      excerpt: 'Newer excerpt',
      coverImage: {
        url: '/placeholder.svg?height=600&width=800',
      },
    })
    expect(posts[1]).toMatchObject({
      title: 'Older Post',
      slug: 'older-post',
      excerpt: 'Older excerpt',
      coverImage: {
        url: '/older.png',
      },
    })
  })

  it('derives slugs directly from listed markdown pathnames without downloading blob bodies', async () => {
    process.env.BLOB_BLOG_PREFIX = 'blog/'
    listBlobMock.mockResolvedValueOnce({
      blobs: [
        createListBlob('blog/first-post.md'),
        createListBlob('blog/second_post_2.md'),
        createListBlob('blog/nested/skip-me.md'),
        createListBlob('blog/ignore.txt'),
        createListBlob('blog/invalid slug.md'),
      ],
      hasMore: false,
    })

    const slugs = await getAllBlogSlugs()

    expect(slugs).toEqual(['first-post', 'second_post_2'])
    expect(listBlobMock).toHaveBeenCalledWith({ prefix: 'blog/', cursor: undefined })
    expect(getBlobMock).not.toHaveBeenCalled()
  })

  it('fetches a post directly by slug and ignores slug frontmatter', async () => {
    process.env.BLOB_BLOG_PREFIX = 'blog'
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      stream: new Response(`---
title: Direct Blob Post
slug: some-other-slug
publishedDate: 2025-03-16
excerpt: Direct fetch
---
Blob body`).body,
    } as Awaited<ReturnType<typeof getBlob>>)

    const post = await getBlogPostBySlug('direct-blob-post')

    expect(getBlobMock).toHaveBeenCalledWith('blog/direct-blob-post.md', {
      access: 'private',
      useCache: false,
    })
    expect(post).toMatchObject({
      title: 'Direct Blob Post',
      slug: 'direct-blob-post',
      excerpt: 'Direct fetch',
    })
  })

  it('returns empty results and logs a one-time structured warning when BLOB_BLOG_PREFIX is missing', async () => {
    vi.resetModules()
    const blogContent = await import('@/lib/blog-content')

    await expect(blogContent.getBlogPosts()).resolves.toEqual([])
    await expect(blogContent.getAllBlogSlugs()).resolves.toEqual([])
    await expect(blogContent.getBlogPostBySlug('missing')).resolves.toBeNull()
    expect(listBlobMock).not.toHaveBeenCalled()
    expect(getBlobMock).not.toHaveBeenCalled()
    expect(consoleWarnMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(consoleWarnMock.mock.calls[0]?.[0]))).toMatchObject({
      event: 'blog_prefix_unset',
    })
  })

  it('rejects invalid slugs without querying Vercel Blob', async () => {
    process.env.BLOB_BLOG_PREFIX = 'blog'

    for (const invalidSlug of [
      '',
      '   ',
      '../secret',
      'nested/post',
      'post.md',
      'post with spaces',
      'post?query=1',
      'post#hash',
    ]) {
      await expect(getBlogPostBySlug(invalidSlug)).resolves.toBeNull()
    }

    expect(getBlobMock).not.toHaveBeenCalled()
  })

  it('skips missing, empty, oversized, and malformed blobs while keeping valid posts', async () => {
    process.env.BLOB_BLOG_PREFIX = 'blog'
    listBlobMock.mockResolvedValueOnce({
      blobs: [
        createListBlob('blog/valid.md'),
        createListBlob('blog/missing-date.md'),
        createListBlob('blog/empty.md'),
        createListBlob('blog/malformed.md'),
        createListBlob('blog/missing.md'),
        createListBlob('blog/too-large-header.md'),
        createListBlob('blog/too-large-stream.md'),
      ],
      hasMore: false,
    })

    const cancelMock = vi.fn().mockResolvedValue(undefined)

    getBlobMock.mockImplementation(async (pathname) => {
      if (pathname === 'blog/valid.md') {
        return {
          statusCode: 200,
          stream: new Response(`---
title: Valid Post
publishedDate: 2024-04-01
---
Valid body`).body,
        } as Awaited<ReturnType<typeof getBlob>>
      }

      if (pathname === 'blog/empty.md') {
        return {
          statusCode: 200,
          stream: new Response('   ').body,
        } as Awaited<ReturnType<typeof getBlob>>
      }

      if (pathname === 'blog/missing-date.md') {
        return {
          statusCode: 200,
          stream: new Response(`---
title: Missing Date
---
No date`).body,
        } as Awaited<ReturnType<typeof getBlob>>
      }

      if (pathname === 'blog/malformed.md') {
        return {
          statusCode: 200,
          stream: new Response(`---
title: broken
publishedDate: [oops
---
Malformed body`).body,
        } as Awaited<ReturnType<typeof getBlob>>
      }

      if (pathname === 'blog/too-large-header.md') {
        return {
          statusCode: 200,
          blob: { size: MAX_BLOG_POST_BLOB_BYTES + 1 },
          stream: { cancel: cancelMock },
        } as unknown as Awaited<ReturnType<typeof getBlob>>
      }

      if (pathname === 'blog/too-large-stream.md') {
        const oversizedChunk = new Uint8Array(MAX_BLOG_POST_BLOB_BYTES + 16).fill(65)
        return {
          statusCode: 200,
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue(oversizedChunk)
              controller.close()
            },
          }),
        } as Awaited<ReturnType<typeof getBlob>>
      }

      return null
    })

    const posts = await getBlogPosts()

    expect(posts).toHaveLength(1)
    expect(posts[0]?.slug).toBe('valid')
    expect(cancelMock).toHaveBeenCalledTimes(1)
    expect(consoleWarnMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(consoleWarnMock.mock.calls[0]?.[0]))).toMatchObject({
      event: 'blog_post_blob_too_large',
      pathname: 'blog/too-large-header.md',
      sizeBytes: MAX_BLOG_POST_BLOB_BYTES + 1,
      maxBytes: MAX_BLOG_POST_BLOB_BYTES,
    })
    expect(JSON.parse(String(consoleWarnMock.mock.calls[1]?.[0]))).toMatchObject({
      event: 'blog_post_blob_too_large',
      pathname: 'blog/too-large-stream.md',
      sizeBytes: MAX_BLOG_POST_BLOB_BYTES + 16,
      maxBytes: MAX_BLOG_POST_BLOB_BYTES,
    })
  })

  it('propagates transient Blob errors so ISR can serve stale-while-error while returning null on 404', async () => {
    process.env.BLOB_BLOG_PREFIX = 'blog'
    listBlobMock.mockRejectedValueOnce(new Error('list 503'))
    await expect(getBlogPosts()).rejects.toThrow('list 503')

    listBlobMock.mockRejectedValueOnce(new Error('list 502'))
    await expect(getAllBlogSlugs()).rejects.toThrow('list 502')

    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('blog/transient-post.md')],
      hasMore: false,
    })
    getBlobMock.mockRejectedValueOnce(new Error('blob 503'))
    await expect(getBlogPosts()).rejects.toThrow('blob 503')

    getBlobMock.mockRejectedValueOnce(new Error('network timeout'))
    await expect(getBlogPostBySlug('transient-slug')).rejects.toThrow('network timeout')

    getBlobMock.mockResolvedValueOnce(null)
    await expect(getBlogPostBySlug('missing-slug')).resolves.toBeNull()

    const notFoundError = new Error('Blob does not exist')
    notFoundError.name = 'BlobNotFoundError'
    getBlobMock.mockRejectedValueOnce(notFoundError)
    await expect(getBlogPostBySlug('not-found-error-slug')).resolves.toBeNull()

    const realBlobNotFoundError = new BlobNotFoundError()
    expect(realBlobNotFoundError.name).toBe('Error')
    getBlobMock.mockRejectedValueOnce(realBlobNotFoundError)
    await expect(getBlogPostBySlug('real-not-found-error-slug')).resolves.toBeNull()
  })
})
