/**
 * lib/firecrawl.mjs —— 把 Firecrawl 的网页抓取能力包成 MCP 工具。
 *
 * 为什么是 HTTP 薄封装而不是自己解析网页：
 *   Firecrawl 的价值恰恰在于「怎么从一团 HTML 里抠出正文」这件事本身就很难 ——
 *   要去掉导航、广告、评论区，要跑 JS 渲染，要处理 PDF 和各种畸形结构。
 *   自己写一遍等于重做它，而且还做不过它。这里只负责把它的 API 转成 MCP 工具。
 *
 * 为什么裸写 https 不用 SDK：
 *   和 server.mjs 一个理由 —— 零依赖才能 `node server.mjs` 直接跑起来。
 *   Firecrawl 的 SDK 是给 Node 项目用的，我们只是转一道 HTTP。
 *
 * 免费额度这件事很关键（docs.firecrawl.dev/rate-limits）：
 *   /scrape 和 /search 不开 key 就能用，有按 IP 的每日限额；
 *   /map 和 /crawl 必须有 key，没 key 直接 401。
 *   所以工具是**按有没有 key 动态暴露**的 —— 没 key 时装上 4 个能用的，
 *   而不是装 8 个然后一半报错让人以为坏了。
 */
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { URL } from 'node:url'

/** 官方托管地址。自托管时用 FIRECRAWL_API_URL 覆盖（自托管通常不要 key）。 */
const DEFAULT_API = 'https://api.firecrawl.dev'

/**
 * 从环境变量读配置。
 *
 * 每次调用都重读而不是模块加载时读一次 —— 用户可能在同一台机器上
 * 用不同 key 跑不同会话，缓存住反而容易拿到过期的。
 */
function conf() {
  const base = (process.env.FIRECRAWL_API_URL || DEFAULT_API).replace(/\/+$/, '')
  // 兼容两种写法：给根地址（自补 /v2）或给到 /v2 为止
  const api = /\/v\d+$/.test(base) ? base : base + '/v2'
  return { api, key: process.env.FIRECRAWL_API_KEY || '' }
}

/**
 * 发一个 JSON 请求。
 *
 * 不用 fetch 是因为 Node 18 之前没有，而这个仓库号称「Node 18 以上都能跑」。
 * 手写 request 还能让我精确控制超时和错误信息。
 */
function postJson(url, body, { key, timeoutMs }) {
  return new Promise((resolve) => {
    let u
    try {
      u = new URL(url)
    } catch {
      resolve({ ok: false, status: 0, error: `地址不合法：${url}` })
      return
    }
    const lib = u.protocol === 'http:' ? httpRequest : httpsRequest
    const payload = JSON.stringify(body)
    const headers = {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
      // 官方建议带 UA，某些站点会据此判断要不要走反爬通道
      'user-agent': 'pi-agent-skills-packet/firecrawl-mcp',
    }
    if (key) headers.authorization = `Bearer ${key}`

    const req = lib(
      u,
      { method: 'POST', headers, timeout: timeoutMs },
      (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (c) => { data += c })
        res.on('end', () => {
          let parsed = null
          try {
            parsed = JSON.parse(data)
          } catch {
            // 网关超时之类会返回 HTML 错误页，别让 JSON.parse 抛出去
          }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: parsed, raw: data })
        })
      }
    )
    req.on('timeout', () => {
      req.destroy()
      resolve({ ok: false, status: 0, error: `请求超时（${timeoutMs}ms）` })
    })
    req.on('error', (e) => resolve({ ok: false, status: 0, error: e?.message ?? String(e) }))
    req.write(payload)
    req.end()
  })
}

/**
 * 把 HTTP 层的失败翻译成用户能看懂的话。
 *
 * 401 在没 key 时是很常见的坑（map / crawl 不支持免 key），
 * 直接抛「401 Unauthorized」用户会以为是 key 配错了，其实是这个端点本来就要钱。
 */
function explain(r, endpoint) {
  const msg = r.body?.error || r.error || r.raw?.slice(0, 300) || ''
  if (r.status === 401 || r.status === 403) {
    if (!conf().key) {
      return (
        `${endpoint} 需要 API key（免费额度里的 ${endpoint} 不支持免 key 调用）。\n` +
        '去 https://firecrawl.dev 注册一个免费 key（送 1000 credits），然后设环境变量：\n' +
        '  FIRECRAWL_API_KEY=fc-你的key\n' +
        '设完重启 Pi 就好。'
      )
    }
    return `${endpoint} 鉴权失败，检查 FIRECRAWL_API_KEY 是否有效。\n${msg}`
  }
  if (r.status === 429) {
    return `触发限额了（免费额度按 IP 每天有上限）。等一会儿，或者配个 key 额度更高。\n${msg}`
  }
  if (r.status === 0) return `请求失败：${msg}`
  return `${endpoint} 返回 ${r.status}：${msg}`
}

/** 抓回来的 markdown 可能很长，按需截断。 */
function clip(text, maxChars) {
  if (!text) return ''
  if (!maxChars || text.length <= maxChars) return text
  return text.slice(0, maxChars) + `\n\n…（已截断，原文 ${text.length} 字符）`
}

// ─────────────────────────────────────────────────────────────────────────────
// 工具定义
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 生成工具列表。
 *
 * 有 key 时多给 map / crawl —— 这两个没 key 必然 401，
 * 与其让人试一次再查文档，不如干脆不出现。
 */
export function createFirecrawlTools() {
  const { key } = conf()
  const hasKey = !!key

  const tools = []

  // ── scrape：单页 ──────────────────────────────────────────────────────────
  tools.push({
    name: 'firecrawl_scrape',
    description:
      '抓单个网页并转成干净 markdown（Firecrawl）。自动去掉导航/广告/评论区，能跑 JS 渲染、能解析 PDF。' +
      '需要「把这一页讲清楚」时用它；只要链接清单用 map。免 key 可用。',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要抓的网址，带 http(s)://' },
        formats: {
          type: 'array',
          items: { type: 'string', enum: ['markdown', 'html', 'links', 'screenshot'] },
          description: '返回格式，默认 ["markdown"]',
        },
        onlyMainContent: { type: 'boolean', description: '只留正文，默认 true' },
        maxChars: { type: 'integer', description: '正文最多返回多少字符，默认 12000，0 表示不截' },
        timeoutMs: { type: 'integer', description: '请求超时毫秒，默认 60000' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    run: async (a) => {
      const c = conf()
      const r = await postJson(
        `${c.api}/scrape`,
        {
          url: a.url,
          formats: a.formats?.length ? a.formats : ['markdown'],
          onlyMainContent: a.onlyMainContent !== false,
        },
        { key: c.key, timeoutMs: a.timeoutMs ?? 60000 }
      )
      if (!r.ok) return { ok: false, text: explain(r, '/scrape') }
      const d = r.body?.data
      if (!d) return { ok: false, text: `返回里没有 data：${r.raw.slice(0, 300)}` }

      const md = clip(d.markdown, a.maxChars ?? 12000)
      const meta = d.metadata || {}
      const head = [
        `# ${meta.title || a.url}`,
        `来源：${meta.sourceURL || a.url}`,
        meta.statusCode ? `状态码：${meta.statusCode}` : '',
        meta.creditsUsed != null ? `消耗 credits：${meta.creditsUsed}` : '',
        meta.cacheState ? `缓存：${meta.cacheState}` : '',
      ].filter(Boolean).join('\n')

      // html / links / screenshot 这些额外格式塞在后面，别把正文挤没了
      const extra = []
      if (d.links?.length) {
        const shown = d.links.slice(0, 50)
        extra.push(`\n===== 链接（${d.links.length} 个${d.links.length > 50 ? '，只列前 50' : ''}）=====\n` + shown.join('\n'))
      }
      if (d.html) extra.push('\n===== HTML =====\n' + clip(d.html, 8000))
      if (d.screenshot) extra.push(`\n===== 截图 =====\n${clip(d.screenshot, 2000)}`)
      if (d.json) extra.push('\n===== 结构化数据 =====\n' + clip(JSON.stringify(d.json), 6000))

      return { ok: true, text: head + '\n\n' + md + extra.join('\n') }
    },
  })

  // ── search：搜索（正文随结果一起回来）──────────────────────────────────────
  tools.push({
    name: 'firecrawl_search',
    description:
      '联网搜索，每条结果直接带正文 markdown（Firecrawl）。' +
      '和普通搜索的区别：它顺手把结果页也抓了，省掉「搜完再一个个抓」那一步。免 key 可用。',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词' },
        limit: { type: 'integer', description: '返回几条，默认 3，最大 10' },
        maxCharsPerResult: { type: 'integer', description: '每条正文最多多少字符，默认 1500，最高 6000' },
        timeoutMs: { type: 'integer', description: '超时毫秒，默认 60000' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: async (a) => {
      const c = conf()
      const limit = Math.min(Math.max(1, a.limit ?? 3), 10)
      const r = await postJson(
        `${c.api}/search`,
        {
          query: a.query,
          limit,
          // 不指定 scrapeOptions 时 description 也有可能直接是正文，
          // 但指定了才能保证拿全。多花的 credits 值得。
          scrapeOptions: { formats: ['markdown'], onlyMainContent: true },
        },
        { key: c.key, timeoutMs: a.timeoutMs ?? 60000 }
      )
      if (!r.ok) return { ok: false, text: explain(r, '/search') }

      const web = r.body?.data?.web || []
      if (!web.length) return { ok: true, text: `没搜到结果：${a.query}` }

      const per = Math.min(Math.max(100, a.maxCharsPerResult ?? 1500), 6000)
      const blocks = web.map((x, i) => {
        const body = clip(x.description || x.markdown || '', per)
        return `## ${i + 1}. ${x.title || '(无标题)'}\n${x.url}\n\n${body}`
      })
      return { ok: true, text: clip(`搜索：${a.query}（${web.length} 条）\n\n` + blocks.join('\n\n---\n\n'), 24000) }
    },
  })

  // ── 以下两个需要 key ──────────────────────────────────────────────────────

  if (hasKey) {
    // ── map：先看站点有哪些页 ──────────────────────────────────────────────
    tools.push({
      name: 'firecrawl_map',
      description:
        '列出一个网站的所有 URL（Firecrawl map）。只发现不抓取，比 crawl 省得多 —— ' +
        '先 map 看清结构，再挑几条用 scrape 抓。需要 API key。',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '站点根地址' },
          search: { type: 'string', description: '可选：按关键词过滤 URL' },
          limit: { type: 'integer', description: '最多返回多少条，默认 50' },
          timeoutMs: { type: 'integer', description: '超时毫秒，默认 60000' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      run: async (a) => {
        const c = conf()
        const r = await postJson(
          `${c.api}/map`,
          { url: a.url, search: a.search, limit: Math.min(Math.max(1, a.limit ?? 50), 200) },
          { key: c.key, timeoutMs: a.timeoutMs ?? 60000 }
        )
        if (!r.ok) return { ok: false, text: explain(r, '/map') }
        const links = r.body?.links || r.body?.data?.links || []
        if (!links.length) return { ok: true, text: `没发现任何 URL：${a.url}` }
        return {
          ok: true,
          text: `${a.url} 共发现 ${links.length} 个 URL：\n\n` + clip(links.join('\n'), 12000),
        }
      },
    })

    // ── crawl：整站 ────────────────────────────────────────────────────────
    tools.push({
      name: 'firecrawl_crawl',
      description:
        '整站抓取（Firecrawl crawl），把站内页面批量转成 markdown。会真的消耗大量 credits，' +
        '先想清楚 limit 再调。需要 API key。',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '起点网址' },
          limit: { type: 'integer', description: '最多抓几页，默认 3，最大 100' },
          maxDepth: { type: 'integer', description: '最多跟几层链接，默认 2' },
          maxCharsPerPage: { type: 'integer', description: '每页正文最多多少字符，默认 2000，最高 12000' },
          timeoutMs: { type: 'integer', description: '超时毫秒，默认 180000（整站慢）' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      run: async (a) => {
        const c = conf()
        const r = await postJson(
          `${c.api}/crawl`,
          {
            url: a.url,
            limit: Math.min(Math.max(1, a.limit ?? 3), 100),
            maxDepth: a.maxDepth ?? 2,
            scrapeOptions: { formats: ['markdown'], onlyMainContent: true },
          },
          { key: c.key, timeoutMs: a.timeoutMs ?? 180000 }
        )
        if (!r.ok) return { ok: false, text: explain(r, '/crawl') }

        // crawl 是异步任务：同步返回里可能只有任务 id，没有 data
        const d = r.body?.data
        const pages = Array.isArray(d) ? d : (d?.data || [])
        if (!pages.length) {
          const id = r.body?.id || r.body?.data?.id
          return {
            ok: true,
            text:
              `抓取任务已提交${id ? `（id: ${id}）` : ''}，但还没跑完。\n` +
              '整站抓取是异步的，先减小 limit，或者改用 map + scrape 自己挑。',
          }
        }

        const per = Math.min(Math.max(100, a.maxCharsPerPage ?? 2000), 12000)
        const blocks = pages.map((p, i) => {
          const meta = p.metadata || {}
          return `## ${i + 1}. ${meta.title || p.url || '(无标题)'}\n${meta.sourceURL || p.url || ''}\n\n${clip(p.markdown, per)}`
        })
        return { ok: true, text: clip(`从 ${a.url} 抓到 ${pages.length} 页：\n\n` + blocks.join('\n\n---\n\n'), 24000) }
      },
    })
  }

  return tools
}

/** 给 install.mjs 和启动日志用的一句话状态。 */
export function describeFirecrawl() {
  const { api, key } = conf()
  const selfHosted = api !== DEFAULT_API + '/v2'
  if (key) return { available: true, tools: 4, text: `firecrawl 已配置 key（${selfHosted ? '自托管 ' : ''}${api}），4 个工具` }
  return {
    available: true,
    tools: 2,
    text: `firecrawl 无 key（${api}），只开 scrape / search 两个免额度工具；map / crawl 需要 FIRECRAWL_API_KEY`,
  }
}
