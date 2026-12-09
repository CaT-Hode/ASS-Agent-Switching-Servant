import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { SelectList } from '@ui-sdk/react/select'
import { ChevronDown } from './icons.jsx'
import './menus.css'

function syncScrollCues(list: HTMLDivElement) {
  const { scrollTop, scrollHeight, clientHeight } = list
  list.toggleAttribute('data-scroll-above', scrollTop > 1)
  list.toggleAttribute('data-scroll-below', scrollHeight - scrollTop - clientHeight > 1)
}

export function GlassSelectList({ children, className = '' }: { children: ReactNode; className?: string }) {
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (list.current) syncScrollCues(list.current) })
  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    const observer = new ResizeObserver(() => syncScrollCues(element))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return <SelectList ref={list} className={`ass-select-scroll-list ${className}`} onScroll={event => syncScrollCues(event.currentTarget)}>
    <span aria-hidden="true" className="ass-select-scroll-cue ass-select-scroll-cue-above"><ChevronDown /></span>
    {children}
    <span aria-hidden="true" className="ass-select-scroll-cue ass-select-scroll-cue-below"><ChevronDown /></span>
  </SelectList>
}
