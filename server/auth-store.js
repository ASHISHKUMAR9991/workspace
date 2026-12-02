import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { promisify } from 'node:util'
import { User, isMongoConnected } from './db.js'

const scrypt = promisify(crypto.scrypt)
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data')
const USERS_FILE = path.join(DATA_DIR, 'users.json')
const COLORS = ['#e5484d', '#f76b15', '#c99a00', '#2f9e44', '#0b9f9a', '#3b5bdb', '#8e4ec6', '#d6409f']

function readUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')) } catch { return [] }
}

function publicUser({ id, username, name, color }) {
  return { id, username, name, color }
}

export async function registerUser({ username, name, password }) {
  const normalized = String(username || '').trim().toLowerCase()
  const displayName = String(name || '').trim().slice(0, 24)
  if (!/^[a-z0-9_.-]{3,24}$/.test(normalized)) throw Object.assign(new Error('Username must be 3–24 letters, numbers, dots, dashes, or underscores.'), { status: 400 })
  if (displayName.length < 2) throw Object.assign(new Error('Enter a display name with at least 2 characters.'), { status: 400 })
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) throw Object.assign(new Error('Password must be 8–128 characters.'), { status: 400 })

  const salt = crypto.randomBytes(16).toString('hex')
  const hash = await scrypt(password, salt, 64)
  const user = {
    id: crypto.randomBytes(12).toString('hex'),
    username: normalized,
    name: displayName,
    color: COLORS[crypto.randomInt(COLORS.length)],
    salt,
    passwordHash: hash.toString('hex'),
    createdAt: Date.now(),
  }
  if (isMongoConnected()) {
    try {
      await User.create(user)
      return publicUser(user)
    } catch (error) {
      if (error.code === 11000) throw Object.assign(new Error('That username is already in use.'), { status: 409 })
      throw error
    }
  }
  if (process.env.NODE_ENV !== 'test') throw new Error('MongoDB Atlas must be connected before using Tandem accounts.')
  const users = readUsers()
  if (users.some((entry) => entry.username === normalized)) throw Object.assign(new Error('That username is already in use.'), { status: 409 })
  users.push(user)
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), { mode: 0o600 })
  return publicUser(user)
}

export async function authenticateUser({ username, password }) {
  const normalized = String(username || '').trim().toLowerCase()
  const user = isMongoConnected()
    ? await User.findOne({ username: normalized }).lean()
    : process.env.NODE_ENV === 'test' ? readUsers().find((entry) => entry.username === normalized) : null
  if (!user || typeof password !== 'string') return null
  const hash = await scrypt(password, user.salt, 64)
  const expected = Buffer.from(user.passwordHash, 'hex')
  if (hash.length !== expected.length || !crypto.timingSafeEqual(hash, expected)) return null
  return publicUser(user)
}

export async function findUser(id) {
  const user = isMongoConnected()
    ? await User.findPublicById(id)
    : process.env.NODE_ENV === 'test' ? readUsers().find((entry) => entry.id === id) : null
  return user ? publicUser(user) : null
}
