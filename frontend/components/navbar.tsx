'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Github, Linkedin, Menu, Plus, X } from 'lucide-react'
import React, { useId, useRef, useState } from 'react'
import { ThemeToggle } from '@/components/theme-toggle'
import { XIcon } from '@/components/x-icon'
import {
  PUBLIC_GITHUB_PROFILE_URL,
  PUBLIC_LINKEDIN_PROFILE_URL,
  PUBLIC_X_PROFILE_URL,
} from '@/lib/ama-intro'

const navItems = [{ name: 'Blog', path: '/blog' }]

const socialLinks = [
  { name: 'GitHub', href: PUBLIC_GITHUB_PROFILE_URL, icon: Github },
  { name: 'LinkedIn', href: PUBLIC_LINKEDIN_PROFILE_URL, icon: Linkedin },
  { name: 'X', href: PUBLIC_X_PROFILE_URL, icon: XIcon },
] as const

export interface NavbarProps {
  onNewChat?: () => void
}

export function Navbar({ onNewChat }: NavbarProps = {}) {
  const pathname = usePathname()
  const [isMenuOpen, setIsMenuOpen] = useState(false)
  const mobileMenuId = useId()
  const menuButtonRef = useRef<HTMLButtonElement>(null)

  const isActivePath = (itemPath: string) =>
    Boolean(pathname) &&
    (pathname === itemPath || (itemPath !== '/' && pathname.startsWith(`${itemPath}/`)))

  // Only map known route prefixes so statically prerendered /_not-found HTML
  // matches client hydration on arbitrary 404 paths.
  const getTerminalPrompt = () => (isActivePath('/blog') ? '~/segov/blog:$' : '~/segov/:$')

  return (
    <nav
      aria-label="Main navigation"
      className="sticky top-0 z-20 shrink-0 h-12 bg-background/85 backdrop-blur-md border-b border-border flex items-center"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && isMenuOpen) {
          event.preventDefault()
          setIsMenuOpen(false)
          menuButtonRef.current?.focus()
        }
      }}
    >
      <div className="container mx-auto flex justify-between items-center px-4 sm:px-6">
        <div className="flex items-center">
          <Link
            href="/"
            aria-current={isActivePath('/') ? 'page' : undefined}
            className="font-mono text-sm font-bold text-foreground hover:opacity-80 transition-opacity"
            onClick={() => setIsMenuOpen(false)}
          >
            {getTerminalPrompt()}
          </Link>
        </div>

        <div className="flex items-center gap-3 md:gap-5">
          {/* Desktop Navigation */}
          <div className="hidden md:flex items-center gap-5">
            {navItems.map((item) => {
              const isActive = isActivePath(item.path)

              return (
                <Link
                  key={item.path}
                  href={item.path}
                  aria-current={isActive ? 'page' : undefined}
                  className={`nav-link text-sm ${isActive ? 'text-foreground font-bold' : 'text-muted-foreground'}`}
                >
                  {item.name}
                </Link>
              )
            })}
            <div className="flex items-center gap-3.5">
              {socialLinks.map((social) => {
                const Icon = social.icon
                return (
                  <a
                    key={social.name}
                    href={social.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={social.name}
                    title={social.name}
                    className="nav-link inline-flex items-center text-muted-foreground hover:text-foreground"
                  >
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </a>
                )
              })}
            </div>
          </div>

          {onNewChat && (
            <button
              type="button"
              onClick={() => {
                setIsMenuOpen(false)
                onNewChat()
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>New chat</span>
            </button>
          )}

          <ThemeToggle />

          {/* Mobile Navigation Toggle */}
          <button
            ref={menuButtonRef}
            type="button"
            aria-label="Toggle navigation"
            aria-expanded={isMenuOpen}
            aria-controls={mobileMenuId}
            className="inline-flex items-center justify-center md:hidden text-foreground"
            onClick={() => setIsMenuOpen((open) => !open)}
          >
            {isMenuOpen ? <X size={24} /> : <Menu size={24} />}
          </button>
        </div>
      </div>

      {/* Mobile Navigation Menu */}
      {isMenuOpen && (
        <div
          id={mobileMenuId}
          className="md:hidden absolute top-full left-0 right-0 bg-background border-t border-b border-border py-4 shadow-lg"
        >
          <div className="container mx-auto flex flex-col space-y-4 px-4">
            {navItems.map((item) => {
              const isActive = isActivePath(item.path)

              return (
                <Link
                  key={item.path}
                  href={item.path}
                  aria-current={isActive ? 'page' : undefined}
                  className={`nav-link text-sm ${isActive ? 'text-foreground font-bold' : 'text-muted-foreground'}`}
                  onClick={() => setIsMenuOpen(false)}
                >
                  {item.name}
                </Link>
              )
            })}
            {socialLinks.map((social) => {
              const Icon = social.icon
              return (
                <a
                  key={social.name}
                  href={social.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="nav-link inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
                  onClick={() => setIsMenuOpen(false)}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                  <span>{social.name}</span>
                </a>
              )
            })}
          </div>
        </div>
      )}
    </nav>
  )
}
