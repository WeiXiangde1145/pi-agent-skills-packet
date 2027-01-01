import assert from 'node:assert/strict'
import { clipAnswer } from '../lib/dsvision.mjs'

assert.equal(clipAnswer('short'), 'short')
assert.equal(clipAnswer('abcdef', 3), 'abc\n\n…（已截断，原文 6 字符）')
assert.equal(clipAnswer('abcdef', 30000), 'abcdef')
assert.equal(clipAnswer('x'.repeat(12001)).length, 12000 + '\n\n…（已截断，原文 12001 字符）'.length)

console.log('✓ DeepSeek vision answer output is capped')
