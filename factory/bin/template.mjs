// {{ a.b.c }} and {{ x | tail 80 }} / {{ x | head 5 }}. Dotted lookups only, no expressions.
const HOLE = /\{\{\s*([A-Za-z_][\w.]*)\s*(?:\|\s*(tail|head)\s+(\d+)\s*)?\}\}/g

export function render(text, ctx) {
  const missing = []
  const out = String(text).replace(HOLE, (_, p, filter, n) => {
    let v = p.split('.').reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), ctx)
    if (v === undefined || v === null) { missing.push(p); return '' }
    v = Array.isArray(v) ? v.join('\n') : typeof v === 'object' ? JSON.stringify(v) : String(v)
    if (filter) {
      const lines = v.split('\n')
      v = (filter === 'tail' ? lines.slice(-Number(n)) : lines.slice(0, Number(n))).join('\n')
    }
    return v
  })
  return { text: out, missing }
}
