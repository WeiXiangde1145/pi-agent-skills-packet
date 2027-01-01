#!/usr/bin/env node
import { createServer } from 'node:http'

const server = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const parsed = JSON.parse(body)
  let data
  if (req.url === '/v2/scrape') {
    data = {
      markdown: 'x'.repeat(14000),
      screenshot: 'z'.repeat(5000),
      json: { blob: 'j'.repeat(9000) },
    }
  } else if (req.url === '/v2/search') {
    data = {
      web: Array.from({ length: parsed.limit }, (_, i) => ({
        title: `result-${i + 1}`,
        url: `https://example.test/${i + 1}`,
        description: 'x'.repeat(3000),
      })),
    }
  } else {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ success: true, data }))
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
process.env.FIRECRAWL_API_URL = `http://127.0.0.1:${port}`
delete process.env.FIRECRAWL_API_KEY

try {
  const { createFirecrawlTools } = await import('../lib/firecrawl.mjs')
  const tools = createFirecrawlTools()
  const scrape = await tools.find((tool) => tool.name === 'firecrawl_scrape').run({
    url: 'https://example.test/large',
    formats: ['markdown', 'screenshot'],
  })
  const jsonLength = JSON.stringify({ blob: 'j'.repeat(9000) }).length
  if (!scrape.text.includes('原文 14000 字符')) throw new Error('scrape default markdown cap was not applied')
  if (!scrape.text.includes('原文 5000 字符')) throw new Error('screenshot output cap was not applied')
  if (!scrape.text.includes(`原文 ${jsonLength} 字符`)) throw new Error('structured-data output cap was not applied')

  const search = await tools.find((tool) => tool.name === 'firecrawl_search').run({ query: 'probe' })
  if ((search.text.match(/^## \d+\./gm) || []).length !== 3) throw new Error('search default result count was not applied')
  if (!search.text.includes('原文 3000 字符')) throw new Error('search per-result cap was not applied')

  console.log('✓ Firecrawl defaults cap response context')
} finally {
  await new Promise((resolve) => server.close(resolve))
}
