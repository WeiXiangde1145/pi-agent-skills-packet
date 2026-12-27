#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = mkdtempSync(path.join(tmpdir(), 'packet-mcp-concurrency-'))
const DATA = Buffer.alloc(1024 * 1024, 97)
const httpServer = createServer((req, res) => {
  if (req.headers.range === 'bytes=0-0') {
    res.writeHead(206, {
      'accept-ranges': 'bytes',
      'content-range': `bytes 0-0/${DATA.length}`,
      'content-length': '1',
    })
    res.end(DATA.subarray(0, 1))
    return
  }

  res.writeHead(200, {
    'accept-ranges': 'bytes',
    'content-length': String(DATA.length),
  })
  let offset = 0
  const timer = setInterval(() => {
    if (res.destroyed) {
      clearInterval(timer)
      return
    }
    const end = Math.min(offset + 32 * 1024, DATA.length)
    res.write(DATA.subarray(offset, end))
    offset = end
    if (offset === DATA.length) {
      clearInterval(timer)
      res.end()
    }
  }, 30)
  res.on('close', () => clearInterval(timer))
})

const responses = new Map()
const waiters = new Map()
let nextId = 1
let stdout = ''
let stderr = ''
let child

function send(message) {
  child.stdin.write(JSON.stringify(message) + '\n')
}

function waitFor(id, timeoutMs = 10000) {
  if (responses.has(id)) return Promise.resolve(responses.get(id))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id)
      reject(new Error(`timed out waiting for JSON-RPC response ${id}\n${stderr}`))
    }, timeoutMs)
    waiters.set(id, (message) => {
      clearTimeout(timer)
      resolve(message)
    })
  })
}

function request(method, params) {
  const id = nextId++
  send({ jsonrpc: '2.0', id, method, params })
  return { id, response: waitFor(id) }
}

try {
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address()
  child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    env: { ...process.env, DL_DIR: TMP, DL_MIRRORS: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    let newline
    while ((newline = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, newline).trim()
      stdout = stdout.slice(newline + 1)
      if (!line) continue
      const message = JSON.parse(line)
      if (message.id === undefined || message.id === null) continue
      responses.set(message.id, message)
      waiters.get(message.id)?.(message)
      waiters.delete(message.id)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })

  const init = request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'concurrency-probe', version: '1.0.0' },
  })
  const initResponse = await init.response
  if (initResponse.error) throw new Error(JSON.stringify(initResponse.error))
  send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

  const download = request('tools/call', {
    name: 'download_file',
    arguments: { url: `http://127.0.0.1:${port}/slow.bin`, threads: 1, outDir: TMP },
  })
  await new Promise((resolve) => setTimeout(resolve, 40))
  const status = request('tools/call', {
    name: 'download_status',
    arguments: {},
  })

  const statusResponse = await status.response
  const downloadResponse = await download.response
  const statusText = statusResponse.result?.content?.[0]?.text || ''
  const downloadText = downloadResponse.result?.content?.[0]?.text || ''

  if (!statusText.includes('running') && !statusText.includes('probing')) {
    throw new Error(`expected status during download, got: ${statusText}`)
  }
  if (!downloadText.includes('下载完成')) {
    throw new Error(`download did not complete successfully: ${downloadText}`)
  }

  const statusIndex = [...responses.keys()].indexOf(status.id)
  const downloadIndex = [...responses.keys()].indexOf(download.id)
  if (statusIndex < 0 || downloadIndex < 0 || statusIndex >= downloadIndex) {
    throw new Error('status response was blocked behind the active download')
  }
  console.log('✓ download_status responds while synchronous download is still running')
} finally {
  if (child && child.exitCode === null) {
    child.stdin.end()
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill()
        resolve()
      }, 5000)
      child.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  await new Promise((resolve) => httpServer.close(resolve))
  rmSync(TMP, { recursive: true, force: true })
}
