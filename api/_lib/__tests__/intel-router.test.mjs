import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import intelHandler from '../../intel.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v },
    status(c) { this.statusCode = c; return this },
    json(d) { this.body = d; return this },
  }
}

test('Vercel api/ serverless function count stays comfortably below Hobby 12-function limit', () => {
  const apiDir = path.join(REPO_ROOT, 'api')
  const fns = []
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '_lib') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(js|ts|mjs)$/.test(entry.name)) fns.push(path.relative(apiDir, full))
    }
  }
  walk(apiDir)
  assert.ok(fns.length <= 10, `Expected <=10 Vercel functions after consolidation, found ${fns.length}: ${fns.join(', ')}`)
  assert.ok(fns.includes('intel.js'))
})

test('api/intel dispatches batch-rationales, event-markets validation, and rejects unknown action', async () => {
  const rBad = mockRes()
  await intelHandler({ method: 'GET', query: {}, url: '/api/intel' }, rBad)
  assert.equal(rBad.statusCode, 400)

  const rEmpty = mockRes()
  await intelHandler({ method: 'POST', query: { __action: 'batch-rationales' }, body: { picks: [] } }, rEmpty)
  assert.equal(rEmpty.statusCode, 200)
  assert.equal(rEmpty.body.success, true)
  assert.deepEqual(rEmpty.body.rationales, {})

  const rEv = mockRes()
  await intelHandler({ method: 'GET', query: { __action: 'event-markets' } }, rEv)
  assert.equal(rEv.statusCode, 400)
  assert.match(rEv.body.error, /eventId/i)
})
