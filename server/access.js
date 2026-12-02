import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const DATA_DIR = path.resolve(process.env.DATA_DIR || './data')
const SECRET_FILE = path.join(DATA_DIR, 'access-secret')
const ROLES = ['viewer', 'commenter', 'editor', 'owner']

fs.mkdirSync(DATA_DIR, { recursive: true })
if (!fs.existsSync(SECRET_FILE)) {
  try {
    fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
}
const SECRET = fs.readFileSync(SECRET_FILE)

function signature(payload) {
  return crypto.createHmac('sha256', SECRET).update(payload).digest('base64url')
}

export function issueAccessToken(workspaceId, role) {
  if (!ROLES.includes(role)) throw new Error('Invalid workspace role')
  const payload = Buffer.from(JSON.stringify({ type: 'workspace', workspaceId, role })).toString('base64url')
  return `${payload}.${signature(payload)}`
}

export function issueSessionToken(user) {
  const payload = Buffer.from(JSON.stringify({
    type: 'session',
    userId: user.id,
    name: user.name,
    color: user.color,
    exp: Date.now() + 14 * 24 * 60 * 60 * 1000,
  })).toString('base64url')
  return `${payload}.${signature(payload)}`
}

function verifySignedToken(token) {
  if (typeof token !== 'string') return null
  const [payload, supplied, extra] = token.split('.')
  if (!payload || !supplied || extra) return null
  const expected = Buffer.from(signature(payload))
  const actual = Buffer.from(supplied)
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

export function verifySessionToken(token) {
  const claims = verifySignedToken(token)
  return claims?.type === 'session' && claims.exp > Date.now() ? claims : null
}

export function verifyAccessToken(token, workspaceId) {
  const claims = verifySignedToken(token)
  const legacySignedWorkspaceToken = claims?.type === undefined
  return (claims?.type === 'workspace' || legacySignedWorkspaceToken) && claims.workspaceId === workspaceId && ROLES.includes(claims.role) ? claims : null
}

export function getBearerToken(req) {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')
  return match?.[1] || null
}

export function getWorkspaceToken(req) {
  return req.headers['x-workspace-access'] || null
}
