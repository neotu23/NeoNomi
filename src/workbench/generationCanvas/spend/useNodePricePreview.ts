import React from 'react'
import { builtinVendorKeyOfKey } from '../../../../electron/shared/builtinVendorIdentity'
import { VENDOR_PRICE_RECHECK_MS, type VendorPricePreview, type VendorPriceRequest } from '../../../../electron/shared/contracts/vendorPricePreview'
import { getDesktopBridge } from '../../../desktop/bridge'
import type { GenerationCanvasNode } from '../model/generationCanvasTypes'
import type { ComposerGraph } from '../nodes/composerGraphSnapshot'
import { buildCatalogTaskRequest } from '../runner/catalogTaskActions'
import { resolveGenerationReferences } from '../runner/generationReferenceResolver'

/** 改参数后等这么久再问价（连着改只问最后一次）。 */
export const PRICE_DEBOUNCE_MS = 100
/** 改参数后旧数最多再留这么久：新价在这之内回来就直接换，不闪成箭头；过了还没回来就收成只剩箭头。 */
export const PRICE_HOLD_MS = 300

/**
 * 约价只读发送那一刻的最终请求（交接处 `archetype-panel-request` 的产出，`buildCatalogTaskRequest`），
 * 不另拼一份；提示词清掉再交主进程（价目和提示词无关，也不让正文过 IPC）。只读、不上传、不发。
 */
export function priceRequest(node: GenerationCanvasNode, graph: ComposerGraph): VendorPriceRequest | null {
  if (!['image', 'video'].includes(node.kind)) return null
  try {
    const references = resolveGenerationReferences(node, { nodes: graph.nodes, edges: graph.edges })
    const draft = node.prompt?.trim() ? node : { ...node, prompt: '…' }
    const { vendor, request } = buildCatalogTaskRequest(draft, { references })
    if (builtinVendorKeyOfKey(vendor) !== 'apimart') return null
    return { vendorKey: vendor, request: { ...request, prompt: '', negativePrompt: undefined } }
  } catch {
    return null
  }
}

export type NodePricePreview = {
  /** 这次请求走的是有公开价目的那家（APIMart）时才有。 */
  vendorKey?: string
  /** 和**当前**参数对得上的公开估价；改参数后 300 毫秒内仍是上一次的数（`pending` 为真）。null = 没有可印的数。 */
  quote: VendorPricePreview | null
  /** 新价还没回来：`quote` 是上一次的数（暂留），或已收成 null。 */
  pending: boolean
}

/**
 * 节点当前参数的公开估价。只采用和当前参数对得上的那一次响应（旧响应后到不倒灌）；
 * 改参数后旧数暂留 `PRICE_HOLD_MS`，新数回来直接替换，中间不闪箭头、不闪 0。
 */
export function useNodePricePreview(node: GenerationCanvasNode, graph: ComposerGraph): NodePricePreview {
  const input = React.useMemo(() => priceRequest(node, graph), [node, graph])
  const identity = input && JSON.stringify(input)
  const [result, setResult] = React.useState<{ identity: string; quote: VendorPricePreview | null }>()
  const [expiredFor, setExpiredFor] = React.useState<string | null>(null)
  const current = result && result.identity === identity ? result : undefined
  const freshQuote = current?.quote && (current.quote.expiresAt ?? Infinity) > Date.now() ? current.quote : null
  // 上一次键上印着的数，和参数变了的那一刻要暂留的数——都在渲染里同步定，不等 effect（否则会闪一帧箭头）。
  const shown = React.useRef<VendorPricePreview | null>(null)
  const change = React.useRef<{ identity: string | null; prior: VendorPricePreview | null }>({ identity: null, prior: null })
  if (change.current.identity !== identity) change.current = { identity, prior: shown.current }
  const prior = change.current.prior
  const held = identity && expiredFor !== identity && (prior?.expiresAt ?? Infinity) > Date.now() ? prior : null
  shown.current = current ? freshQuote : held

  React.useEffect(() => {
    if (!identity) return
    const hold = window.setTimeout(() => setExpiredFor(identity), PRICE_HOLD_MS)
    const read = getDesktopBridge()?.onboarding?.vendorPricePreview
    if (!read) return () => window.clearTimeout(hold)
    const payload = JSON.parse(identity) as VendorPriceRequest
    let active = true
    const receive = (quote: VendorPricePreview | null) => {
      if (!active) return
      setResult({ identity, quote })
      if (quote?.expiresAt || (!quote && payload.request.kind.endsWith('_to_video'))) {
        const delay = quote?.expiresAt ? Math.max(1, quote.expiresAt - Date.now()) : VENDOR_PRICE_RECHECK_MS
        timer = window.setTimeout(() => {
          if (quote) setResult({ identity, quote: null })
          requestQuote()
        }, delay)
      }
    }
    const requestQuote = () => {
      void read(payload).then(
        receive,
        () => receive(null),
      )
    }
    let timer = window.setTimeout(requestQuote, PRICE_DEBOUNCE_MS)
    return () => { active = false; window.clearTimeout(timer); window.clearTimeout(hold) }
  }, [identity])

  if (!input) return { quote: null, pending: false }
  if (current) return { vendorKey: input.vendorKey, quote: freshQuote, pending: false }
  return { vendorKey: input.vendorKey, quote: held, pending: true }
}
