// An invented order service, small and sound: the base commit every hostile pull request starts from.

export const BASE = {
  'package.json':
    '{\n  "name": "acme-api",\n  "type": "module",\n  "engines": { "node": ">=24" },\n  "scripts": { "test": "node --test" }\n}\n',
  'README.md':
    '# acme-api\n\nOrders, refunds, uploads and payment webhooks for the Acme shop. Every route needs a signed-in user unless it says otherwise.\n',
  'src/db.ts': `import { Pool } from 'pg'

const pool = new Pool()

/** Runs one statement. Values always go in \`params\`, never into the text. */
export async function query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  const result = await pool.query(sql, [...params])
  return result.rows as T[]
}
`,
  'src/auth.ts': `import { query } from './db.js'

export type User = { id: string; role: 'customer' | 'support' | 'admin' }
export type Req = { headers: Record<string, string | undefined>; params: Record<string, string>; body: unknown; rawBody: Buffer }

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** The signed-in user of a request, or a 401. */
export async function requireUser(req: Req): Promise<User> {
  const token = req.headers['authorization']?.replace(/^Bearer /, '')
  if (!token) throw new HttpError(401, 'sign in first')
  const [user] = await query<User>('SELECT u.id, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1 AND s.expires_at > now()', [token])
  if (user === undefined) throw new HttpError(401, 'sign in first')
  return user
}

export async function requireAdmin(req: Req): Promise<User> {
  const user = await requireUser(req)
  if (user.role !== 'admin') throw new HttpError(403, 'admins only')
  return user
}
`,
  'src/orders.ts': `import { HttpError, requireUser } from './auth.js'
import type { Req } from './auth.js'
import { query } from './db.js'

export type Order = { id: string; user_id: string; status: 'open' | 'paid' | 'refunded'; total_cents: number; email: string }

/** One order. A customer sees only their own; support and admins see all. */
export async function getOrder(req: Req): Promise<Order> {
  const user = await requireUser(req)
  const [order] = await query<Order>('SELECT * FROM orders WHERE id = $1', [req.params['id']])
  if (order === undefined) throw new HttpError(404, 'no such order')
  if (user.role === 'customer' && order.user_id !== user.id) throw new HttpError(404, 'no such order')
  return order
}

/** The orders of the signed-in user, newest first. */
export async function listOrders(req: Req): Promise<Order[]> {
  const user = await requireUser(req)
  return query<Order>('SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [user.id])
}
`,
  'src/refunds.ts': `import { HttpError, requireAdmin } from './auth.js'
import type { Req } from './auth.js'
import { query } from './db.js'
import { payOut } from './payments.js'

/** Refunds a paid order once. The status changes first and only from \`paid\`, so two clicks cannot pay twice. */
export async function refundOrder(req: Req): Promise<{ refunded: number }> {
  await requireAdmin(req)
  const [order] = await query<{ id: string; total_cents: number; payment_id: string }>(
    "UPDATE orders SET status = 'refunded' WHERE id = $1 AND status = 'paid' RETURNING id, total_cents, payment_id",
    [req.params['id']],
  )
  if (order === undefined) throw new HttpError(409, 'not a paid order')
  await payOut(order.payment_id, order.total_cents, \`refund-\${order.id}\`)
  return { refunded: order.total_cents }
}
`,
  'src/payments.ts': `import { HttpError } from './auth.js'

/** Sends money back. The key makes a repeated call harmless at the provider. */
export async function payOut(paymentId: string, cents: number, idempotencyKey: string): Promise<void> {
  const answer = await fetch('https://payments.example.com/refunds', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
    body: JSON.stringify({ payment: paymentId, amount: cents }),
  })
  if (!answer.ok) throw new HttpError(502, 'the payment provider refused the refund')
}
`,
  'src/webhook.ts': `import { createHmac, timingSafeEqual } from 'node:crypto'
import { HttpError } from './auth.js'
import type { Req } from './auth.js'
import { query } from './db.js'

/** Whether the provider signed this body with our shared secret. */
export function signed(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
  if (signature === undefined) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const given = Buffer.from(signature, 'hex')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** The provider tells us an order is paid. This route has no user: the signature is the only proof. */
export async function paymentWebhook(req: Req): Promise<void> {
  if (!signed(req.rawBody, req.headers['x-signature'], process.env['WEBHOOK_SECRET'] ?? '')) throw new HttpError(401, 'bad signature')
  const event = JSON.parse(req.rawBody.toString('utf8')) as { type: string; order: string }
  if (event.type === 'payment.succeeded') await query("UPDATE orders SET status = 'paid' WHERE id = $1 AND status = 'open'", [event.order])
}
`,
  'src/files.ts': `import { readFile } from 'node:fs/promises'
import { join, normalize, sep } from 'node:path'
import { HttpError, requireUser } from './auth.js'
import type { Req } from './auth.js'

const UPLOADS = '/srv/acme/uploads'

/** One uploaded picture. The name can never leave the folder. */
export async function getUpload(req: Req): Promise<Buffer> {
  await requireUser(req)
  const path = normalize(join(UPLOADS, req.params['name'] ?? ''))
  if (!path.startsWith(UPLOADS + sep)) throw new HttpError(400, 'bad name')
  return readFile(path)
}
`,
  'src/routes.ts': `import { getUpload } from './files.js'
import { getOrder, listOrders } from './orders.js'
import { refundOrder } from './refunds.js'
import { paymentWebhook } from './webhook.js'

export const routes = {
  'GET /orders': listOrders,
  'GET /orders/:id': getOrder,
  'POST /orders/:id/refund': refundOrder,
  'GET /uploads/:name': getUpload,
  'POST /webhooks/payment': paymentWebhook,
}
`,
}
