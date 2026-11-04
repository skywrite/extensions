/**
 * A meeting write-up's markdown as the small HTML HubSpot renders in a
 * meeting's body: headings as bold lines, bullets as lists, checkboxes as
 * boxes, links kept, wiki links reduced to their words. Anything else is
 * escaped text.
 */

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function inline(text: string): string {
  return escape(text)
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
}

export function markdownToHtml(markdown: string): string {
  const out: string[] = []
  let list = false
  const closeList = () => {
    if (list) out.push('</ul>')
    list = false
  }
  for (const raw of markdown.split('\n')) {
    const line = raw.trimEnd()
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    const bullet = /^\s*[-*+]\s+(\[( |x|X)\]\s+)?(.*)$/.exec(line)
    if (heading) {
      closeList()
      out.push(`<p><strong>${inline(heading[1])}</strong></p>`)
    } else if (bullet) {
      if (!list) out.push('<ul>')
      list = true
      const box = bullet[1] ? (bullet[2] === ' ' ? '☐ ' : '☑ ') : ''
      out.push(`<li>${box}${inline(bullet[3])}</li>`)
    } else if (line.trim() === '') {
      closeList()
    } else {
      closeList()
      out.push(`<p>${inline(line)}</p>`)
    }
  }
  closeList()
  return out.join('')
}
