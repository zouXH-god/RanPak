import assert from 'node:assert/strict'
import { useOpenPages } from '../src/composables/useOpenPages.js'

const { pages, openPage, closePage, routeKey, cacheKey } = useOpenPages()
const route = (fullPath, name = 'mcpHub', meta = { pageKey: '/mcp' }) => ({ fullPath, path: fullPath.split('?')[0], name, meta })
openPage(route('/ssh-tool', 'sshTool', {}))
const mcpRequests = [
  '/mcp?kind=ssh&profileId=one&quick=1',
  '/mcp?kind=ssh&profileId=one',
  '/mcp',
  '/mcp?kind=ssh&folderId=folder&quick=1',
  '/mcp?kind=dns&account=example',
]
for (const path of mcpRequests) openPage(route(path))
assert.equal(pages.value.length, 2)
assert.equal(pages.value.filter(p => p.routeName === 'mcpHub').length, 1)
assert.equal(pages.value[1].path, '/mcp', 'returning to the tab must not replay a creation request')
assert.equal(new Set(mcpRequests.map(p => cacheKey(route(p)))).size, 1)
assert.equal(routeKey(route(mcpRequests[0])), '/mcp')

// Previously query-specific entries are collapsed as soon as the MCP tab opens.
closePage('/mcp')
openPage(route('/mcp?kind=ssh&profileId=old', 'mcpHub', {}))
openPage(route('/mcp?kind=dns', 'mcpHub', {}))
openPage(route('/mcp'))
assert.equal(pages.value.filter(p => p.routeName === 'mcpHub').length, 1)
assert.equal(pages.value[1].key, '/mcp')

// Other tools can still use separate tabs for meaningful query variants.
openPage(route('/clock?mode=alarm', 'clock', {}))
openPage(route('/clock?mode=timer', 'clock', {}))
assert.equal(pages.value.filter(p => p.routeName === 'clock').length, 2)
const before = cacheKey(route('/mcp'))
closePage('/mcp')
assert.notEqual(cacheKey(route('/mcp')), before)
openPage(route('/mcp'))
assert.equal(pages.value.filter(p => p.routeName === 'mcpHub').length, 1)
console.log('MCP singleton tab and cache identity regression tests passed')
