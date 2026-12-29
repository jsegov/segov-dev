import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { FALLBACK_AMA_INTRO, type AmaIntroData } from '@/lib/ama-intro'
;(globalThis as typeof globalThis & { React: typeof React }).React = React

const { getEdgeConfigMock, amaWorkspaceMock } = vi.hoisted(() => ({
  getEdgeConfigMock: vi.fn(),
  amaWorkspaceMock: vi.fn(({ intro }: { intro: AmaIntroData }) => (
    <div data-testid="ama-workspace" data-source={intro.source}>
      <h1>{intro.name}</h1>
      <p>{intro.about}</p>
    </div>
  )),
}))

vi.mock('@vercel/edge-config', () => ({
  get: getEdgeConfigMock,
}))

vi.mock('@/components/ama/ama-workspace', () => ({
  AmaWorkspace: amaWorkspaceMock,
}))

import Home, { metadata as homeMetadata, revalidate as homeRevalidate } from '@/app/page'

describe('home page backed by Edge Config intro data', () => {
  const originalEdgeConfig = process.env.EDGE_CONFIG

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.EDGE_CONFIG = 'https://edge-config.example'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    if (originalEdgeConfig === undefined) {
      delete process.env.EDGE_CONFIG
    } else {
      process.env.EDGE_CONFIG = originalEdgeConfig
    }
  })

  it('configures 5-minute ISR and root canonical metadata', () => {
    expect(homeRevalidate).toBe(300)
    expect(homeMetadata.alternates?.canonical).toBe('/')
  })

  it('passes sanitized AmaIntroData from Edge Config directly to AmaWorkspace', async () => {
    getEdgeConfigMock.mockResolvedValueOnce({
      about: {
        description:
          'I build distributed systems and AI tools. Visit the AMA page to ask questions.',
      },
      career: [
        {
          title: 'Senior Software Engineer',
          companyName: 'Example Co',
          startDate: '2024-01-01',
          endDate: null,
          description: 'Built systems.',
          skills: ['TypeScript', 'AWS'],
        },
      ],
      projects: [
        {
          name: 'segov.dev',
          description: 'Portfolio site',
          skills: ['Next.js', 'React'],
          githubUrl: 'https://github.com/jsegov/segov-dev',
          websiteUrl: 'https://segov.dev',
        },
      ],
    })

    const { container } = render(await Home())

    expect(screen.getByTestId('ama-workspace')).toHaveAttribute('data-source', 'edge_config')
    expect(screen.getByText('I build distributed systems and AI tools.')).toBeInTheDocument()
    expect(container.querySelector('nav')).toBeNull()

    expect(amaWorkspaceMock).toHaveBeenCalledTimes(1)
    const passedProps = amaWorkspaceMock.mock.calls[0]?.[0] as { intro: AmaIntroData }
    expect(passedProps.intro).toMatchObject({
      source: 'edge_config',
      name: 'Jonathan Segovia',
      headline: 'Senior Software Engineer',
      about: 'I build distributed systems and AI tools.',
      careerSummary: 'Currently Senior Software Engineer at Example Co (since Jan 2024).',
    })
    expect(passedProps.intro.about).not.toMatch(/visit the ama page/i)
  })

  it('falls back gracefully to FALLBACK_AMA_INTRO when EDGE_CONFIG is unset', async () => {
    delete process.env.EDGE_CONFIG

    render(await Home())

    expect(screen.getByTestId('ama-workspace')).toHaveAttribute('data-source', 'fallback')
    expect(amaWorkspaceMock).toHaveBeenCalledTimes(1)
    const passedProps = amaWorkspaceMock.mock.calls[0]?.[0] as { intro: AmaIntroData }
    expect(passedProps.intro).toEqual(FALLBACK_AMA_INTRO)
    expect(getEdgeConfigMock).not.toHaveBeenCalled()
  })

  it('falls back gracefully to FALLBACK_AMA_INTRO when Edge Config fails', async () => {
    getEdgeConfigMock.mockRejectedValueOnce(new Error('edge config unavailable'))

    render(await Home())

    expect(screen.getByTestId('ama-workspace')).toHaveAttribute('data-source', 'fallback')
    expect(amaWorkspaceMock).toHaveBeenCalledTimes(1)
    const passedProps = amaWorkspaceMock.mock.calls[0]?.[0] as { intro: AmaIntroData }
    expect(passedProps.intro).toEqual(FALLBACK_AMA_INTRO)
  })
})
