import { useCallback, useEffect, useState } from 'react'

export type NavKey =
  | 'overview'
  | 'manage'
  | 'models'
  | 'personas'
  | 'tools'
  | 'logs'
export type ManageTabKey = 'overview' | 'private' | 'group' | 'access'
export type PersonaTabKey = 'agent' | 'chat'

export interface RouteState {
  nav: NavKey
  manageTab: ManageTabKey
  personaTab: PersonaTabKey
  canonicalPath: string
}

const MANAGE_TABS_SET = new Set<ManageTabKey>([
  'overview',
  'private',
  'group',
  'access',
])

const PERSONA_TABS_SET = new Set<PersonaTabKey>(['agent', 'chat'])

function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

export function getNavPath(
  nav: NavKey,
  manageTab: ManageTabKey = 'overview',
  personaTab: PersonaTabKey = 'agent',
): string {
  switch (nav) {
    case 'overview':
      return '/'
    case 'manage':
      return `/manage/${manageTab}`
    case 'models':
      return '/models'
    case 'personas':
      return `/personas/${personaTab}`
    case 'tools':
      return '/tools'
    case 'logs':
      return '/logs'
  }
}

export function parseRoute(pathname: string): RouteState {
  const normalized = normalizePathname(pathname)

  if (normalized === '/' || normalized === '/overview') {
    return {
      nav: 'overview',
      manageTab: 'overview',
      personaTab: 'agent',
      canonicalPath: '/',
    }
  }

  if (normalized === '/manage') {
    return {
      nav: 'manage',
      manageTab: 'overview',
      personaTab: 'agent',
      canonicalPath: '/manage/overview',
    }
  }

  if (normalized.startsWith('/manage/')) {
    const sub = normalized.slice('/manage/'.length) as ManageTabKey
    if (MANAGE_TABS_SET.has(sub)) {
      return {
        nav: 'manage',
        manageTab: sub,
        personaTab: 'agent',
        canonicalPath: `/manage/${sub}`,
      }
    }
  }

  if (normalized === '/models') {
    return {
      nav: 'models',
      manageTab: 'overview',
      personaTab: 'agent',
      canonicalPath: '/models',
    }
  }

  if (normalized === '/personas') {
    return {
      nav: 'personas',
      manageTab: 'overview',
      personaTab: 'agent',
      canonicalPath: '/personas/agent',
    }
  }

  if (normalized.startsWith('/personas/')) {
    const sub = normalized.slice('/personas/'.length) as PersonaTabKey
    if (PERSONA_TABS_SET.has(sub)) {
      return {
        nav: 'personas',
        manageTab: 'overview',
        personaTab: sub,
        canonicalPath: `/personas/${sub}`,
      }
    }
  }

  if (normalized === '/tools') {
    return {
      nav: 'tools',
      manageTab: 'overview',
      personaTab: 'agent',
      canonicalPath: '/tools',
    }
  }

  if (normalized === '/logs') {
    return {
      nav: 'logs',
      manageTab: 'overview',
      personaTab: 'agent',
      canonicalPath: '/logs',
    }
  }

  return {
    nav: 'overview',
    manageTab: 'overview',
    personaTab: 'agent',
    canonicalPath: '/',
  }
}

export function useAppRoute() {
  const [route, setRoute] = useState<RouteState>(() =>
    parseRoute(window.location.pathname),
  )

  useEffect(() => {
    if (window.location.pathname !== route.canonicalPath) {
      window.history.replaceState(null, '', route.canonicalPath)
    }
  }, [route.canonicalPath])

  useEffect(() => {
    const handlePopState = () => {
      setRoute(parseRoute(window.location.pathname))
    }

    window.addEventListener('popstate', handlePopState)
    return () => {
      window.removeEventListener('popstate', handlePopState)
    }
  }, [])

  const navigate = useCallback((path: string) => {
    const next = parseRoute(path)
    if (window.location.pathname !== next.canonicalPath) {
      window.history.pushState(null, '', next.canonicalPath)
    }
    setRoute(next)
  }, [])

  return {
    nav: route.nav,
    manageTab: route.manageTab,
    personaTab: route.personaTab,
    canonicalPath: route.canonicalPath,
    navigate,
  }
}
