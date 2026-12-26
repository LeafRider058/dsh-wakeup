/** Lightweight bilingual (zh / en) helper auto-detecting DeepSeek Harness UI language. */

import { useEffect, useState } from 'react'

export type WakeupLocale = 'zh' | 'en'

export function detectWakeupLocale(): WakeupLocale {
  if (typeof document !== 'undefined') {
    const htmlLang = (document.documentElement.lang || '').toLowerCase()
    if (htmlLang.startsWith('en')) return 'en'
    if (htmlLang.startsWith('zh')) return 'zh'
    const dataLocale = (
      document.documentElement.getAttribute('data-locale') ||
      document.documentElement.getAttribute('data-lang') ||
      ''
    ).toLowerCase()
    if (dataLocale.startsWith('en')) return 'en'
    if (dataLocale.startsWith('zh')) return 'zh'
  }
  if (typeof navigator !== 'undefined') {
    const navLang = (navigator.language || '').toLowerCase()
    if (navLang.startsWith('en')) return 'en'
  }
  return 'zh'
}

export function useWakeupLocale(): WakeupLocale {
  const [locale, setLocale] = useState<WakeupLocale>(() => detectWakeupLocale())

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = (): void => {
      const next = detectWakeupLocale()
      setLocale((prev) => (prev === next ? prev : next))
    }
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['lang', 'data-locale', 'data-lang'],
    })
    return () => observer.disconnect()
  }, [])

  return locale
}

export function pickText(locale: WakeupLocale, zh: string, en: string): string {
  return locale === 'en' ? en : zh
}
