// Finding things in a drawn view, for the tests (the same helpers as kothar-deep-research's test-core.ts).
import type { ExtensionView } from '@kothar/extension-api'

export function nodes(view: ExtensionView): ExtensionView[] {
  const children = view.type === 'stack' || view.type === 'row' || view.type === 'card' || view.type === 'section' ? view.children : view.type === 'split' ? [view.side, view.main] : []
  return [view, ...children.flatMap(nodes)]
}
export const nodeOf = <T extends ExtensionView['type']>(view: ExtensionView, type: T) =>
  nodes(view).find((n): n is Extract<ExtensionView, { type: T }> => n.type === type)
export const listed = (view: ExtensionView) => nodeOf(view, 'list')?.items.map((i) => i.label) ?? []
export const button = (view: ExtensionView, label: string) => nodes(view).find((n): n is Extract<ExtensionView, { type: 'button' }> => n.type === 'button' && n.label === label)
export const texts = (view: ExtensionView) =>
  nodes(view).flatMap((n) => (n.type === 'text' || n.type === 'heading' || n.type === 'markdown' ? [n.text] : n.type === 'empty' ? [n.title ?? '', n.text] : []))
