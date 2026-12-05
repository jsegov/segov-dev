// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  hasJsonContentType,
  isSameOriginRequest,
  readJsonBodyWithLimit,
  sanitizeAmaConversationId,
} from '@/lib/ama-request-guard'

describe('ama-request-guard', () => {
  describe('isSameOriginRequest', () => {
    it('allows requests with neither Sec-Fetch-Site nor Origin', () => {
      const req = new Request('https://www.segov.dev/api/chat', { method: 'POST' })
      expect(isSameOriginRequest(req)).toBe(true)
    })

    it('rejects Sec-Fetch-Site: cross-site even when Origin is absent or matching', () => {
      const reqWithoutOrigin = new Request('https://www.segov.dev/api/chat', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      })
      const reqWithOrigin = new Request('https://www.segov.dev/api/chat', {
        method: 'POST',
        headers: {
          'Sec-Fetch-Site': 'CROSS-SITE',
          Origin: 'https://www.segov.dev',
        },
      })
      expect(isSameOriginRequest(reqWithoutOrigin)).toBe(false)
      expect(isSameOriginRequest(reqWithOrigin)).toBe(false)
    })

    it('allows matching origins for localhost, production, and proxied previews', () => {
      expect(
        isSameOriginRequest(
          new Request('http://localhost:3000/api/chat', {
            method: 'POST',
            headers: { Origin: 'http://localhost:3000', 'Sec-Fetch-Site': 'same-origin' },
          }),
        ),
      ).toBe(true)

      expect(
        isSameOriginRequest(
          new Request('https://www.segov.dev/api/chat', {
            method: 'POST',
            headers: { Origin: 'https://www.segov.dev', 'Sec-Fetch-Site': 'same-origin' },
          }),
        ),
      ).toBe(true)

      expect(
        isSameOriginRequest(
          new Request('http://127.0.0.1:3000/api/chat', {
            method: 'POST',
            headers: {
              Origin: 'https://segov-dev-pr-99.vercel.app',
              'X-Forwarded-Proto': 'https, http',
              'X-Forwarded-Host': 'segov-dev-pr-99.vercel.app, internal',
            },
          }),
        ),
      ).toBe(true)
    })

    it('rejects mismatched, malformed, null, path-suffixed, and protocol-downgraded origins', () => {
      expect(
        isSameOriginRequest(
          new Request('https://www.segov.dev/api/chat', {
            method: 'POST',
            headers: { Origin: 'https://evil.example' },
          }),
        ),
      ).toBe(false)

      expect(
        isSameOriginRequest(
          new Request('https://www.segov.dev/api/chat', {
            method: 'POST',
            headers: { Origin: 'null' },
          }),
        ),
      ).toBe(false)

      expect(
        isSameOriginRequest(
          new Request('https://www.segov.dev/api/chat', {
            method: 'POST',
            headers: { Origin: 'https://www.segov.dev/' },
          }),
        ),
      ).toBe(false)

      expect(
        isSameOriginRequest(
          new Request('http://www.segov.dev/api/chat', {
            method: 'POST',
            headers: {
              Origin: 'http://www.segov.dev',
              'X-Forwarded-Proto': 'https',
              'X-Forwarded-Host': 'www.segov.dev',
            },
          }),
        ),
      ).toBe(false)
    })
  })

  describe('hasJsonContentType', () => {
    it('accepts application/json case-insensitively with optional parameters', () => {
      expect(
        hasJsonContentType(
          new Request('http://localhost/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      ).toBe(true)

      expect(
        hasJsonContentType(
          new Request('http://localhost/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'Application/JSON; charset=utf-8' },
          }),
        ),
      ).toBe(true)
    })

    it('rejects missing or non-JSON content types', () => {
      expect(hasJsonContentType(new Request('http://localhost/api/chat', { method: 'POST' }))).toBe(
        false,
      )
      expect(
        hasJsonContentType(
          new Request('http://localhost/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          }),
        ),
      ).toBe(false)
      expect(
        hasJsonContentType(
          new Request('http://localhost/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/jsonp' },
          }),
        ),
      ).toBe(false)
    })
  })

  describe('readJsonBodyWithLimit', () => {
    it('parses valid JSON within the byte limit', async () => {
      const req = new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      })
      await expect(readJsonBodyWithLimit(req, 64)).resolves.toEqual({
        ok: true,
        body: { ok: true },
      })
    })

    it('rejects payloads exceeding declared Content-Length without reading', async () => {
      const req = new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '1024' },
        body: JSON.stringify({ ok: true }),
      })
      await expect(readJsonBodyWithLimit(req, 64)).resolves.toEqual({
        ok: false,
        reason: 'payload_too_large',
      })
    })

    it('enforces UTF-8 byte length on streamed multi-byte payloads', async () => {
      // Each emoji is 4 UTF-8 bytes; 10 emojis + JSON quotes/wrapper > 32 bytes even though string length < 32.
      const body = JSON.stringify({ text: '😀'.repeat(10) })
      const req = new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      await expect(readJsonBodyWithLimit(req, 32)).resolves.toEqual({
        ok: false,
        reason: 'payload_too_large',
      })
    })

    it('returns invalid_json on malformed or empty JSON', async () => {
      const req = new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid',
      })
      await expect(readJsonBodyWithLimit(req, 64)).resolves.toEqual({
        ok: false,
        reason: 'invalid_json',
      })
    })
  })

  describe('sanitizeAmaConversationId', () => {
    const baseReq = new Request('https://www.segov.dev/api/chat', { method: 'POST' })

    it('rewrites synth- prefixes in production unless a matching secret is provided', () => {
      const sanitized = sanitizeAmaConversationId('synth-123', baseReq, {
        VERCEL_ENV: 'production',
      })
      expect(sanitized).toMatch(/^visitor-[0-9a-f-]{36}$/)

      const caseVariant = sanitizeAmaConversationId('  SYNTH-456 ', baseReq, {
        VERCEL_ENV: 'production',
      })
      expect(caseVariant).toMatch(/^visitor-[0-9a-f-]{36}$/)

      const trustedReq = new Request('https://www.segov.dev/api/chat', {
        method: 'POST',
        headers: { 'X-Ama-Synth-Secret': 'top-secret' },
      })
      expect(
        sanitizeAmaConversationId('synth-789', trustedReq, {
          VERCEL_ENV: 'production',
          AMA_SYNTH_TRACE_SECRET: 'top-secret',
        }),
      ).toBe('synth-789')
    })

    it('preserves non-synth IDs in production and synth- IDs in preview/development', () => {
      expect(
        sanitizeAmaConversationId('visitor-session-1', baseReq, { VERCEL_ENV: 'production' }),
      ).toBe('visitor-session-1')
      expect(sanitizeAmaConversationId('synth-local-1', baseReq, {})).toBe('synth-local-1')
      expect(sanitizeAmaConversationId('synth-preview-1', baseReq, { VERCEL_ENV: 'preview' })).toBe(
        'synth-preview-1',
      )
    })
  })
})
