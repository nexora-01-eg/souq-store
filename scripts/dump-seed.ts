/**
 * Static demo build helper.
 *
 * Boots the real server data layer (schema + demo seed + catalog generator),
 * then dumps products, orders and demo accounts to public/data/catalog.json so
 * the browser-only build can run with exactly the same data, no server.
 *
 * Run with: npx tsx scripts/dump-seed.ts
 */
import fs from 'node:fs'
import path from 'node:path'
import { all, initSchema, openDb, seedDemo } from '../server/db'

interface ProductRow {
  id: number
  slug: string
  name: string
  description: string
  category: string
  price_cents: number
  stock: number
  emoji: string
  color: string
  active: number
}

interface OrderRow {
  id: number
  customer_name: string
  phone: string
  address: string
  total_cents: number
  status: 'paid' | 'shipped' | 'cancelled'
  created_at: string
}

interface OrderItemRow {
  order_id: number
  product_id: number
  name: string
  price_cents: number
  qty: number
}

const dbPath = path.join('/tmp', `souq-seed-${Date.now()}.db`)
const db = openDb(dbPath)
initSchema(db)
seedDemo(db)

const productRows = all<ProductRow>(db, 'SELECT * FROM products ORDER BY id')
const orderRows = all<OrderRow>(db, 'SELECT * FROM orders ORDER BY id')
const itemRows = all<OrderItemRow>(
  db,
  'SELECT order_id, product_id, name, price_cents, qty FROM order_items ORDER BY order_id',
)

const itemsByOrder = new Map<number, OrderItemRow[]>()
for (const it of itemRows) {
  const list = itemsByOrder.get(it.order_id) ?? []
  list.push(it)
  itemsByOrder.set(it.order_id, list)
}

const products = productRows.map((p) => ({
  id: p.id,
  slug: p.slug,
  name: p.name,
  description: p.description,
  category: p.category,
  priceCents: p.price_cents,
  stock: p.stock,
  emoji: p.emoji,
  color: p.color,
  active: p.active === 1,
}))

const orders = orderRows.map((o) => ({
  id: o.id,
  customerName: o.customer_name,
  userEmail: null as string | null,
  phone: o.phone,
  address: o.address,
  totalCents: o.total_cents,
  status: o.status,
  createdAt: o.created_at,
  items: (itemsByOrder.get(o.id) ?? []).map((i) => ({
    productId: i.product_id,
    name: i.name,
    priceCents: i.price_cents,
    qty: i.qty,
  })),
}))

// Demo accounts. Passwords are plain here on purpose: the static build has no
// server, so sign-in is a browser-local demo, not real authentication.
const users = [
  { id: 1, email: 'admin@demo.local', name: 'مدير المتجر', role: 'admin', password: 'admin1234' },
  { id: 2, email: 'customer@demo.local', name: 'عميل تجريبي', role: 'customer', password: 'customer1234' },
]

const out = {
  generatedAt: new Date().toISOString(),
  note: 'Demo data generated from the server seed. Payments are simulated.',
  users,
  products,
  orders,
  nextProductId: Math.max(0, ...products.map((p) => p.id)) + 1,
  nextOrderId: Math.max(0, ...orders.map((o) => o.id)) + 1,
  nextUserId: 3,
}

const outPath = path.join(process.cwd(), 'public', 'data', 'catalog.json')
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, JSON.stringify(out))
fs.rmSync(dbPath, { force: true })

console.log(
  `catalog.json: ${products.length} products, ${orders.length} orders, ${(fs.statSync(outPath).size / 1024).toFixed(0)} KB`,
)
