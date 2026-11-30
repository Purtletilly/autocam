// Turns the Vite build (dist/) into ONE self-contained page fragment for publishing:
// <title>, viewport-fit meta, the CSS inline, the markup, and the JS inline.
// The host wraps it in its own <html><head><body>, so none of those tags are written here.
import { readFileSync, writeFileSync } from 'node:fs'

const dist = new URL('../dist/', import.meta.url)
let html = readFileSync(new URL('index.html', dist), 'utf8')

const css = [...html.matchAll(/<link rel="stylesheet"[^>]*href="\.\/(assets\/[^"]+\.css)"[^>]*>/g)].map((m) => readFileSync(new URL(m[1], dist), 'utf8'))
const js = [...html.matchAll(/<script type="module"[^>]*src="\.\/(assets\/[^"]+\.js)"[^>]*><\/script>/g)].map((m) => readFileSync(new URL(m[1], dist), 'utf8'))
if (!css.length || !js.length) throw new Error('expected one stylesheet and one script in dist/index.html')

const body = html.match(/<body>([\s\S]*)<\/body>/)[1]
  .replace(/<script type="module"[^>]*><\/script>/g, '')
  .trim()
const title = html.match(/<title>([^<]*)<\/title>/)[1]

const safe = (code) => code.replace(/<\/script/gi, '<\\/script')
const out = `<title>${title}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>
${css.join('\n')}
</style>
${body}
<script type="module">
${safe(js.join('\n'))}
</script>
`
writeFileSync(new URL('../artifact.html', import.meta.url), out)
console.log(`artifact.html: ${(out.length / 1024).toFixed(0)} KB`)
