import type { Metadata } from 'next'
import { AmaWorkspace } from '@/components/ama/ama-workspace'
import { getAmaIntroData } from '@/lib/content'

export const revalidate = 300

export const metadata: Metadata = {
  alternates: {
    canonical: '/',
  },
}

export default async function Home() {
  const intro = await getAmaIntroData()

  return <AmaWorkspace intro={intro} />
}
