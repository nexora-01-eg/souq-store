/**
 * Browser-only data layer for the static demo build.
 *
 * The original app talks to an Express API backed by SQLite. In this build
 * there is no server at all: the same endpoints are answered in the browser,
 * seeded from `data/catalog.json` (generated from the real server seed) and
 * kept in localStorage. Behaviour, validation and messages follow
 * `server/routes/*` so the UI does not need to change.
 *
 * Payments stay simulated on purpose: the card is checked with the same Luhn
 * and expiry rules as the server, nothing is ever charged, and the demo
 * decline card keeps declining.
 */
import {
  cvcValid,
  expiryValid,
  isTestDecline,
  luhnValid,
  requireInt,
  requireText,
  slugify,
} from '../server/logic'
import type {
  AdminOrder,
  Order,
  OrderStatus,
  Product,
  ProductsResponse,
  ProductWithSold,
  Reports,
  User,
} from './lib/types'

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
}

interface StoredUser extends User {
  password: string
}

interface LocalDb {
  version: 1
  products: Product[]
  orders: AdminOrder[]
  users: StoredUser[]
  sessionUserId: number | null
  nextProductId: number
  nextOrderId: number
  nextUserId: number
}

const STORE_KEY = 'souq-static-db-v1'
const CATALOG_URL = `${import.meta.env.BASE_URL}data/catalog.json`
const ORDER_STATUSES: OrderStatus[] = ['paid', 'shipped', 'cancelled']

let dbPromise: Promise<LocalDb> | null = null

function save(db: LocalDb): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(db))
  } catch {
    // Storage full or disabled (private mode): keep working in memory.
  }
}

async function loadDb(): Promise<LocalDb> {
  if (!dbPromise) {
    dbPromise = (async () => {
      try {
        const raw = localStorage.getItem(STORE_KEY)
        if (raw) {
          const parsed = JSON.parse(raw) as LocalDb
          if (parsed && parsed.version === 1 && Array.isArray(parsed.products)) return parsed
        }
      } catch {
        // Corrupt payload: fall through and reseed.
      }
      const res = await fetch(CATALOG_URL, { cache: 'no-cache' })
      if (!res.ok) throw new ApiError('تعذر تحميل بيانات المتجر', 500)
      const seed = (await res.json()) as Omit<LocalDb, 'version' | 'sessionUserId'>
      const fresh: LocalDb = { version: 1, sessionUserId: null, ...seed }
      save(fresh)
      return fresh
    })()
  }
  return dbPromise
}

function currentUser(db: LocalDb): User | null {
  if (db.sessionUserId === null) return null
  const u = db.users.find((x) => x.id === db.sessionUserId)
  if (!u) return null
  return { id: u.id, email: u.email, name: u.name, role: u.role }
}

function requireUser(db: LocalDb): User {
  const user = currentUser(db)
  if (!user) throw new ApiError('يجب تسجيل الدخول أولاً', 401)
  return user
}

function requireAdmin(db: LocalDb): User {
  const user = requireUser(db)
  if (user.role !== 'admin') throw new ApiError('هذه الصفحة للمشرف فقط', 403)
  return user
}

function toProduct(p: Product): Product {
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    description: p.description,
    category: p.category,
    priceCents: p.priceCents,
    stock: p.stock,
    emoji: p.emoji,
    color: p.color,
    active: p.active,
  }
}

function normalizeEmoji(value: unknown): string {
  if (typeof value !== 'string') return '🛍️'
  const t = value.trim().slice(0, 8)
  return t || '🛍️'
}

function normalizeColor(value: unknown): string {
  if (typeof value !== 'string') return '#7946e5'
  return /^#[0-9a-fA-F]{6}$/.test(value.trim()) ? value.trim().toLowerCase() : '#7946e5'
}

function stamp(date = new Date()): string {
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

function parseStatus(value: unknown): OrderStatus {
  const s = requireText(value, 3, 20, 'الحالة')
  if (!ORDER_STATUSES.includes(s as OrderStatus)) throw new ApiError('حالة الطلب غير معروفة', 422)
  return s as OrderStatus
}

function clampDays(value: string | null): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 14
  return Math.min(90, Math.max(1, Math.floor(n)))
}

function soldMap(orders: AdminOrder[]): Map<number, number> {
  const map = new Map<number, number>()
  for (const o of orders) {
    if (o.status !== 'paid' && o.status !== 'shipped') continue
    for (const it of o.items) map.set(it.productId, (map.get(it.productId) ?? 0) + it.qty)
  }
  return map
}

function listProducts(db: LocalDb, params: URLSearchParams): ProductsResponse {
  const search = params.get('search')?.trim() || undefined
  const category = params.get('category')?.trim() || undefined
  const minRaw = params.get('min')
  const maxRaw = params.get('max')
  const min = minRaw !== null && Number.isFinite(Number(minRaw)) ? Math.round(Number(minRaw)) : null
  const max = maxRaw !== null && Number.isFinite(Number(maxRaw)) ? Math.round(Number(maxRaw)) : null
  const sort = params.get('sort') ?? 'newest'
  const page = Math.max(1, Math.floor(Number(params.get('page') ?? 1) || 1))
  const perPage = Math.min(48, Math.max(6, Math.floor(Number(params.get('perPage') ?? 12) || 12)))

  const needle = search?.toLowerCase()
  let rows = db.products.filter((p) => {
    if (!p.active) return false
    if (needle && !p.name.toLowerCase().includes(needle) && !p.description.toLowerCase().includes(needle)) return false
    if (category && p.category !== category) return false
    if (min !== null && p.priceCents < min) return false
    if (max !== null && p.priceCents > max) return false
    return true
  })

  rows = [...rows].sort((a, b) => {
    switch (sort) {
      case 'price_asc':
        return a.priceCents - b.priceCents
      case 'price_desc':
        return b.priceCents - a.priceCents
      case 'name':
        return a.name.localeCompare(b.name, 'ar')
      default:
        return b.id - a.id
    }
  })

  const total = rows.length
  const start = (page - 1) * perPage
  const items = rows.slice(start, start + perPage).map(toProduct)

  const counts = new Map<string, number>()
  for (const p of db.products) {
    if (!p.active) continue
    counts.set(p.category, (counts.get(p.category) ?? 0) + 1)
  }
  const categories = [...counts.entries()]
    .map(([c, count]) => ({ category: c, count }))
    .sort((a, b) => b.count - a.count)

  return { items, total, page, pages: Math.max(1, Math.ceil(total / perPage)), categories }
}

function createOrder(db: LocalDb, body: Record<string, unknown>): Order {
  const customer = (body.customer ?? {}) as Record<string, unknown>
  const payment = (body.payment ?? {}) as Record<string, unknown>

  const name = requireText(customer.name, 2, 80, 'الاسم')
  const phone = requireText(customer.phone, 8, 20, 'رقم الهاتف')
  if (!/^[0-9+\-\s]+$/.test(phone)) throw new ApiError('رقم الهاتف غير صالح', 422)
  const address = requireText(customer.address, 5, 200, 'العنوان')

  if (!luhnValid(payment.number)) {
    throw new ApiError('رقم البطاقة غير صالح — للتجربة استخدم 4242 4242 4242 4242', 422)
  }
  if (!expiryValid(payment.exp)) throw new ApiError('تاريخ انتهاء الصلاحية غير صالح (MM/YY)', 422)
  if (!cvcValid(payment.cvc)) throw new ApiError('رمز الأمان غير صالح', 422)
  if (isTestDecline(payment.number)) {
    throw new ApiError('رفض البنك التجريبي هذه البطاقة — جرّب بطاقة أخرى', 402)
  }

  const rawItems = body.items
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new ApiError('السلة فارغة', 400)
  if (rawItems.length > 50) throw new ApiError('عدد المنتجات في السلة كبير جداً', 400)

  const qtyMap = new Map<number, number>()
  for (const raw of rawItems) {
    const productId = requireInt((raw as { productId?: unknown })?.productId, 1, 1_000_000_000, 'معرف المنتج')
    const qty = requireInt((raw as { qty?: unknown })?.qty, 1, 99, 'الكمية')
    qtyMap.set(productId, (qtyMap.get(productId) ?? 0) + qty)
  }

  let total = 0
  const lines: { id: number; name: string; price: number; qty: number }[] = []
  for (const [productId, qty] of qtyMap) {
    const p = db.products.find((x) => x.id === productId)
    if (!p || !p.active) throw new ApiError('منتج غير موجود في السلة', 404)
    if (p.stock < qty) throw new ApiError(`الكمية المطلوبة من «${p.name}» غير متوفرة (المتاح ${p.stock})`, 409)
    total += p.priceCents * qty
    lines.push({ id: p.id, name: p.name, price: p.priceCents, qty })
  }

  for (const line of lines) {
    const p = db.products.find((x) => x.id === line.id)
    if (p) p.stock -= line.qty
  }

  const user = currentUser(db)
  const order: AdminOrder = {
    id: db.nextOrderId++,
    customerName: name,
    userEmail: user?.email ?? null,
    phone,
    address,
    totalCents: total,
    status: 'paid',
    createdAt: stamp(),
    items: lines.map((l) => ({ productId: l.id, name: l.name, priceCents: l.price, qty: l.qty })),
  }
  db.orders.push(order)
  return order
}

function buildReports(db: LocalDb, days: number): Reports {
  const now = Date.now()
  const since = stamp(new Date(now - days * 86400000))
  const prevSince = stamp(new Date(now - 2 * days * 86400000))

  const inWindow = db.orders.filter((o) => o.createdAt >= since)
  const billable = inWindow.filter((o) => o.status === 'paid' || o.status === 'shipped')
  const revenueCents = billable.reduce((s, o) => s + o.totalCents, 0)
  const paidOrders = billable.length
  const allOrders = inWindow.length
  const unitsSold = billable.reduce((s, o) => s + o.items.reduce((n, i) => n + i.qty, 0), 0)
  const lowStockList = db.products
    .filter((p) => p.active && p.stock <= 8)
    .sort((a, b) => a.stock - b.stock)
  const lowStockCount = lowStockList.length

  const byDay = new Map<string, { revenueCents: number; orders: number }>()
  for (const o of billable) {
    const day = o.createdAt.slice(0, 10)
    const cur = byDay.get(day) ?? { revenueCents: 0, orders: 0 }
    cur.revenueCents += o.totalCents
    cur.orders += 1
    byDay.set(day, cur)
  }
  const series: Reports['series'] = []
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(now - i * 86400000).toISOString().slice(0, 10)
    const row = byDay.get(day)
    series.push({ day, revenueCents: row?.revenueCents ?? 0, orders: row?.orders ?? 0 })
  }

  const productMap = new Map(db.products.map((p) => [p.id, p]))
  const top = new Map<string, { name: string; emoji: string; qty: number; revenueCents: number }>()
  for (const o of billable) {
    for (const it of o.items) {
      const key = String(it.productId)
      const cur = top.get(key) ?? {
        name: it.name,
        emoji: productMap.get(it.productId)?.emoji ?? '🛍️',
        qty: 0,
        revenueCents: 0,
      }
      cur.qty += it.qty
      cur.revenueCents += it.qty * it.priceCents
      top.set(key, cur)
    }
  }
  const topProducts = [...top.values()].sort((a, b) => b.revenueCents - a.revenueCents).slice(0, 5)

  const previous = db.orders.filter((o) => o.createdAt >= prevSince && o.createdAt < since)
  const prevBillable = previous.filter((o) => o.status === 'paid' || o.status === 'shipped')
  const prevRevenue = prevBillable.reduce((s, o) => s + o.totalCents, 0)
  const prevCount = prevBillable.length
  const pct = (current: number, before: number): number | null =>
    before > 0 ? Math.round(((current - before) / before) * 100) : null

  return {
    days,
    kpis: {
      revenueCents,
      paidOrders,
      allOrders,
      unitsSold,
      avgOrderCents: paidOrders > 0 ? Math.round(revenueCents / paidOrders) : 0,
      lowStockCount,
    },
    previous: { revenueCents: prevRevenue, paidOrders: prevCount },
    trends: { revenuePct: pct(revenueCents, prevRevenue), ordersPct: pct(paidOrders, prevCount) },
    series,
    topProducts,
    lowStock: lowStockList.slice(0, 10).map((p) => ({
      id: p.id,
      name: p.name,
      stock: p.stock,
      emoji: p.emoji,
      category: p.category,
    })),
  }
}

async function route<T>(rawPath: string, options: RequestOptions): Promise<T> {
  const [pathname, queryString] = rawPath.split('?')
  const params = new URLSearchParams(queryString ?? '')
  const method = options.method ?? 'GET'
  const body = (options.body ?? {}) as Record<string, unknown>
  const db = await loadDb()

  // ---- auth ---------------------------------------------------------------
  if (pathname === '/api/auth/me' && method === 'GET') {
    return { user: currentUser(db) } as T
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const email = requireText(body.email, 5, 120, 'البريد الإلكتروني').toLowerCase()
    const password = requireText(body.password, 1, 100, 'كلمة المرور')
    const user = db.users.find((u) => u.email === email)
    if (!user || user.password !== password) {
      throw new ApiError('البريد الإلكتروني أو كلمة المرور غير صحيحة', 401)
    }
    db.sessionUserId = user.id
    save(db)
    return { user: { id: user.id, email: user.email, name: user.name, role: user.role } } as T
  }

  if (pathname === '/api/auth/register' && method === 'POST') {
    const name = requireText(body.name, 2, 80, 'الاسم')
    const email = requireText(body.email, 5, 120, 'البريد الإلكتروني').toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new ApiError('البريد الإلكتروني غير صالح', 422)
    const password = requireText(body.password, 6, 100, 'كلمة المرور')
    if (db.users.some((u) => u.email === email)) throw new ApiError('هذا البريد الإلكتروني مسجل بالفعل', 409)
    const user: StoredUser = { id: db.nextUserId++, email, name, role: 'customer', password }
    db.users.push(user)
    db.sessionUserId = user.id
    save(db)
    return { user: { id: user.id, email: user.email, name: user.name, role: user.role } } as T
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    db.sessionUserId = null
    save(db)
    return { ok: true } as T
  }

  // ---- public catalog -----------------------------------------------------
  if (pathname === '/api/products' && method === 'GET') {
    return listProducts(db, params) as T
  }

  const productMatch = /^\/api\/products\/(.+)$/.exec(pathname)
  if (productMatch && method === 'GET') {
    const slug = decodeURIComponent(productMatch[1])
    const product = db.products.find((p) => p.slug === slug && p.active)
    if (!product) throw new ApiError('المنتج غير موجود', 404)
    return toProduct(product) as T
  }

  // ---- orders -------------------------------------------------------------
  if (pathname === '/api/orders' && method === 'POST') {
    const order = createOrder(db, body)
    save(db)
    return order as T
  }

  const orderMatch = /^\/api\/orders\/(\d+)$/.exec(pathname)
  if (orderMatch && method === 'GET') {
    const id = Number(orderMatch[1])
    const order = db.orders.find((o) => o.id === id)
    if (!order) throw new ApiError('الطلب غير موجود', 404)
    return order as T
  }

  if (pathname === '/api/my/orders' && method === 'GET') {
    const user = requireUser(db)
    const items = db.orders
      .filter((o) => o.userEmail !== null && o.userEmail === user.email)
      .sort((a, b) => b.id - a.id)
      .slice(0, 50)
    return { items } as T
  }

  // ---- admin --------------------------------------------------------------
  if (pathname === '/api/admin/products' && method === 'GET') {
    requireAdmin(db)
    const sold = soldMap(db.orders)
    const items: ProductWithSold[] = [...db.products]
      .sort((a, b) => b.id - a.id)
      .map((p) => ({ ...toProduct(p), sold: sold.get(p.id) ?? 0 }))
    return { items } as T
  }

  if (pathname === '/api/admin/products' && method === 'POST') {
    requireAdmin(db)
    const name = requireText(body.name, 2, 100, 'اسم المنتج')
    const category = requireText(body.category, 2, 50, 'الفئة')
    const priceCents = requireInt(body.priceCents, 0, 100_000_000, 'السعر')
    const stock = requireInt(body.stock, 0, 1_000_000, 'المخزون')
    const description = typeof body.description === 'string' ? body.description.trim().slice(0, 500) : ''

    let slug = slugify(name)
    if (db.products.some((p) => p.slug === slug)) slug = `${slug}-${Date.now().toString(36)}`
    const product: Product = {
      id: db.nextProductId++,
      slug,
      name,
      description,
      category,
      priceCents,
      stock,
      emoji: normalizeEmoji(body.emoji),
      color: normalizeColor(body.color),
      active: true,
    }
    db.products.push(product)
    save(db)
    return toProduct(product) as T
  }

  const adminProductMatch = /^\/api\/admin\/products\/(\d+)$/.exec(pathname)
  if (adminProductMatch && method === 'PATCH') {
    requireAdmin(db)
    const id = Number(adminProductMatch[1])
    const current = db.products.find((p) => p.id === id)
    if (!current) throw new ApiError('المنتج غير موجود', 404)
    if (body.name !== undefined) current.name = requireText(body.name, 2, 100, 'اسم المنتج')
    if (body.category !== undefined) current.category = requireText(body.category, 2, 50, 'الفئة')
    if (body.priceCents !== undefined) current.priceCents = requireInt(body.priceCents, 0, 100_000_000, 'السعر')
    if (body.stock !== undefined) current.stock = requireInt(body.stock, 0, 1_000_000, 'المخزون')
    if (body.description !== undefined && typeof body.description === 'string') {
      current.description = body.description.trim().slice(0, 500)
    }
    if (body.emoji !== undefined) current.emoji = normalizeEmoji(body.emoji)
    if (body.color !== undefined) current.color = normalizeColor(body.color)
    if (body.active !== undefined) current.active = Boolean(body.active)
    save(db)
    return toProduct(current) as T
  }

  const stockMatch = /^\/api\/admin\/products\/(\d+)\/stock$/.exec(pathname)
  if (stockMatch && method === 'PATCH') {
    requireAdmin(db)
    const id = Number(stockMatch[1])
    const current = db.products.find((p) => p.id === id)
    if (!current) throw new ApiError('المنتج غير موجود', 404)
    current.stock = requireInt(body.stock, 0, 1_000_000, 'المخزون')
    save(db)
    return toProduct(current) as T
  }

  if (adminProductMatch && method === 'DELETE') {
    requireAdmin(db)
    const id = Number(adminProductMatch[1])
    const index = db.products.findIndex((p) => p.id === id)
    if (index < 0) throw new ApiError('المنتج غير موجود', 404)
    const used = db.orders.some((o) => o.items.some((i) => i.productId === id))
    if (used) throw new ApiError('المنتج موجود في طلبات سابقة — أخفيه بدلاً من حذفه', 409)
    db.products.splice(index, 1)
    save(db)
    return { ok: true } as T
  }

  if (pathname === '/api/admin/orders' && method === 'GET') {
    requireAdmin(db)
    const status = params.get('status')
    let rows = [...db.orders].sort((a, b) => b.id - a.id)
    if (status) {
      parseStatus(status)
      rows = rows.filter((o) => o.status === status)
    }
    return { items: rows.slice(0, 300) } as T
  }

  const statusMatch = /^\/api\/admin\/orders\/(\d+)\/status$/.exec(pathname)
  if (statusMatch && method === 'PATCH') {
    requireAdmin(db)
    const id = Number(statusMatch[1])
    const next = parseStatus(body.status)
    const order = db.orders.find((o) => o.id === id)
    if (!order) throw new ApiError('الطلب غير موجود', 404)
    if (order.status !== next) {
      if (next === 'cancelled') {
        for (const it of order.items) {
          const p = db.products.find((x) => x.id === it.productId)
          if (p) p.stock += it.qty
        }
      }
      if (order.status === 'cancelled') {
        for (const it of order.items) {
          const p = db.products.find((x) => x.id === it.productId)
          if (!p || p.stock < it.qty) {
            throw new ApiError('لا يمكن إعادة تفعيل الطلب — المخزون غير كافٍ', 409)
          }
        }
        for (const it of order.items) {
          const p = db.products.find((x) => x.id === it.productId)
          if (p) p.stock -= it.qty
        }
      }
      order.status = next
      save(db)
    }
    return { ok: true, status: next } as T
  }

  if (pathname === '/api/admin/reports' && method === 'GET') {
    requireAdmin(db)
    return buildReports(db, clampDays(params.get('days'))) as T
  }

  throw new ApiError('المسار غير موجود', 404)
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  // A small delay keeps loading states visible instead of flashing.
  await new Promise((resolve) => setTimeout(resolve, 40))
  return route<T>(path, options)
}
