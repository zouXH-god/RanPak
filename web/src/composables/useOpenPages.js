import { computed, reactive } from 'vue'
import { featureGroups, featureKey, routePath } from '../data/features.js'

const fallbackPages = {
  '/home': { label: '首页', icon: 'House' },
}

const featurePages = new Map(
  featureGroups.flatMap((group) => group.items).map((item) => [featureKey(item), item]),
)

const state = reactive({
  pages: [],
  cacheEpochs: {},
})

function normalizedRouteKey(route) {
  if (route?.meta?.pageKey) return String(route.meta.pageKey)
  return String(route?.fullPath || route?.path || '').replace(/#.*$/, '')
}

function pageMeta(route) {
  const key = normalizedRouteKey(route)
  const exact = featurePages.get(key)
  const byPath = [...featurePages.values()].find((item) => routePath(item.to) === route.path)
  const fallback = fallbackPages[route.path]
  return {
    key,
    path: key,
    routeName: String(route.name || ''),
    label: exact?.label || byPath?.label || fallback?.label || route.meta?.title || '未命名页面',
    icon: exact?.icon || byPath?.icon || fallback?.icon || 'Document',
  }
}

function openPage(route) {
  if (!route?.name || route.meta?.overlay) return
  const page = pageMeta(route)
  if (!page.key) return
  const matches = (item) => item.key === page.key || (route.meta?.pageKey && item.routeName === page.routeName)
  const index = state.pages.findIndex(matches)
  if (index >= 0) state.pages[index] = page
  else state.pages.push(page)
  // Collapse earlier query-specific entries too, retaining the original position.
  if (route.meta?.pageKey && index >= 0) {
    state.pages = state.pages.filter((item, position) => position === index || !matches(item))
  }
}

function closePage(key) {
  const index = state.pages.findIndex((item) => item.key === key)
  if (index < 0) return { closed: null, next: null }
  const closed = state.pages[index]
  state.pages.splice(index, 1)
  // SSH owns live xterm instances and remote shells. Giving it a new cache key
  // here does not evict the old KeepAlive entry; it creates a second page
  // instance when reopened, leaving the first terminal detached. Reuse the
  // cached SSH component so its terminal and session state stay paired.
  if (closed.routeName !== 'sshTool') {
    state.cacheEpochs[key] = Number(state.cacheEpochs[key] || 0) + 1
  }
  return { closed, next: state.pages[index - 1] || state.pages[index] || null }
}

function cacheKey(route) {
  const key = normalizedRouteKey(route)
  return `${key}::${Number(state.cacheEpochs[key] || 0)}`
}

export function useOpenPages() {
  return {
    pages: computed(() => state.pages),
    openPage,
    closePage,
    cacheKey,
    routeKey: normalizedRouteKey,
  }
}
