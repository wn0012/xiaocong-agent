import assert from 'node:assert/strict'
import { fetchBiliJson } from '../lib/hands-3d.mjs'

let apiCalls = 0
let homeCalls = 0

const data = await fetchBiliJson('https://api.bilibili.com/x/web-interface/view?bvid=BV1TEST123456', {
  fetchImpl: async (url, init = {}) => {
    const u = String(url)
    if (u === 'https://www.bilibili.com/') {
      homeCalls += 1
      const cookieVal = homeCalls === 1 ? 'buvid3=old; Path=/' : 'buvid3=fresh; b_nut=123; Path=/'
      return new Response('<html>ok</html>', {
        status: 200,
        headers: { 'set-cookie': cookieVal },
      })
    }
    apiCalls += 1
    if (apiCalls === 1) {
      return new Response('<!DOCTYPE html><html>412</html>', { status: 412 })
    }
    assert.match(String(init?.headers?.cookie || ''), /buvid3=fresh/)
    return new Response(JSON.stringify({ code: 0, data: { title: 'ok' } }), { status: 200 })
  },
})

assert.equal(homeCalls, 2)
assert.equal(apiCalls, 2)
assert.equal(data.code, 0)
assert.equal(data.data.title, 'ok')
console.log('BILI_412_TEST_PASSED')
