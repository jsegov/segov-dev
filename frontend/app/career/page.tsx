import type { Metadata } from 'next'
import { connection } from 'next/server'
import { Navbar } from '@/components/navbar'
import { getCareerEntries, type CareerEntry } from '@/lib/content'

const careerDateFormatter = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
})

function formatCareerDate(date: string): string {
  return careerDateFormatter.format(new Date(date))
}

export const metadata: Metadata = {
  title: 'Career | Jonathan Segovia',
  description: 'Professional journey and experience of Jonathan Segovia',
}

export default async function CareerPage() {
  await connection()

  let careerEntries: CareerEntry[] = []
  let error = null

  try {
    careerEntries = await getCareerEntries()
  } catch (err) {
    console.error('[CareerPage] Failed to fetch career entries:', err)
    error = 'Failed to load career data.'
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Navbar />

      <main id="main-content" className="container mx-auto px-4 py-12">
        <div className="terminal-container max-w-4xl mx-auto">
          <div className="terminal-header">
            <h1 className="terminal-title">Career</h1>
          </div>

          <div className="terminal-line">
            <span className="terminal-command">$ cat career.json</span>
          </div>

          {error ? (
            <div className="mt-8 p-4 border border-destructive/30 bg-destructive/10 text-destructive rounded">
              <p>{error}</p>
            </div>
          ) : careerEntries.length === 0 ? (
            <div className="mt-8 p-4 border border-border/30 rounded">
              <p>No career entries found.</p>
            </div>
          ) : (
            <div className="mt-8 space-y-8">
              {careerEntries.map((entry, index) => (
                <div
                  key={index}
                  className="border border-border/30 rounded p-6 bg-card text-card-foreground"
                >
                  <div className="flex flex-col md:flex-row md:justify-between md:items-start mb-3">
                    <h2 className="text-2xl font-bold">{entry.title}</h2>
                    <div className="text-sm text-muted-foreground">
                      {formatCareerDate(entry.startDate)} -{' '}
                      {entry.endDate ? formatCareerDate(entry.endDate) : 'Present'}
                    </div>
                  </div>
                  <div className="text-lg mb-4">{entry.companyName}</div>
                  <p className="text-muted-foreground mb-4">{entry.description}</p>

                  {entry.skills && entry.skills.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {entry.skills.map((skill, skillIndex) => (
                        <span
                          key={skillIndex}
                          className="text-xs px-2 py-1 bg-muted text-muted-foreground border border-border/30 rounded"
                        >
                          {skill}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </main>
    </div>
  )
}
