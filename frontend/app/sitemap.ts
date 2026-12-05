import type { MetadataRoute } from 'next'
import { getAllBlogSlugs } from '@/lib/blog-content'

const SITE_URL = 'https://www.segov.dev'

export const revalidate = 3600

const STATIC_ROUTES = ['', '/career', '/projects', '/ama', '/blog'] as const

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticEntries: MetadataRoute.Sitemap = STATIC_ROUTES.map((route) => ({
    url: `${SITE_URL}${route}`,
    changeFrequency: route === '' || route === '/blog' ? 'weekly' : 'monthly',
    priority: route === '' ? 1 : 0.8,
  }))

  let blogSlugs: string[] = []
  try {
    blogSlugs = await getAllBlogSlugs()
  } catch (error) {
    console.error('[sitemap] Failed to load blog slugs:', error)
  }

  const blogEntries: MetadataRoute.Sitemap = blogSlugs.map((slug) => ({
    url: `${SITE_URL}/blog/${encodeURIComponent(slug)}`,
    changeFrequency: 'monthly',
    priority: 0.7,
  }))

  return [...staticEntries, ...blogEntries]
}
