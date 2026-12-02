import mongoose from 'mongoose'

const { Schema } = mongoose

const userSchema = new Schema({
  id: { type: String, required: true, unique: true, index: true },
  username: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
  name: { type: String, required: true, trim: true },
  color: { type: String, required: true },
  salt: { type: String, required: true },
  passwordHash: { type: String, required: true },
  createdAt: { type: Number, required: true },
}, { versionKey: false })
userSchema.statics.findPublicById = function findPublicById(id) {
  return this.findOne({ id }).select('id username name color -_id').lean()
}

const permissionSchema = new Schema({
  userId: { type: String, required: true },
  role: { type: String, required: true, enum: ['viewer', 'commenter', 'editor', 'owner'] },
}, { _id: false })

const workspaceSchema = new Schema({
  id: { type: String, required: true, unique: true, index: true },
  title: { type: String, required: true, maxlength: 120 },
  type: { type: String, required: true, enum: ['doc', 'board'], default: 'doc' },
  ownerId: { type: String, required: true },
  ownerUserId: { type: String, required: true, index: true },
  permission: { type: String, required: true, enum: ['viewer', 'commenter', 'editor'] },
  permissions: { type: [permissionSchema], default: [] },
  accessClaimed: { type: Boolean, default: true },
  createdAt: { type: Number, required: true },
  updatedAt: { type: Number, required: true },
}, { versionKey: false })
workspaceSchema.virtual('owner', {
  ref: 'TandemUser',
  localField: 'ownerUserId',
  foreignField: 'id',
  justOne: true,
})
workspaceSchema.statics.findByPublicId = function findByPublicId(id) {
  return this.findOne({ id })
}
workspaceSchema.pre('findOneAndUpdate', function updateWorkspaceTimestamp() {
  const update = this.getUpdate() || {}
  update.$set = update.$set || {}
  update.$set.updatedAt ??= Date.now()
  this.setUpdate(update)
})

const commentSchema = new Schema({
  id: { type: String, required: true },
  workspaceId: { type: String, required: true, index: true },
  author: { type: String, required: true, maxlength: 60 },
  color: { type: String, required: true },
  text: { type: String, required: true, maxlength: 4000 },
  quote: { type: String, maxlength: 160, default: '' },
  ts: { type: Number, required: true },
  resolved: { type: Boolean, default: false },
}, { versionKey: false })
commentSchema.index({ workspaceId: 1, id: 1 }, { unique: true })

const stateSchema = new Schema({
  workspaceId: { type: String, required: true, unique: true, index: true },
  update: { type: Buffer, required: true },
  updatedAt: { type: Number, required: true },
}, { versionKey: false })

const versionSchema = new Schema({
  id: { type: String, required: true },
  workspaceId: { type: String, required: true, index: true },
  label: { type: String, required: true, maxlength: 120 },
  author: { type: String, required: true, maxlength: 60 },
  ts: { type: Number, required: true },
  update: { type: String, required: true },
}, { versionKey: false })
versionSchema.index({ workspaceId: 1, id: 1 }, { unique: true })

const attachmentSchema = new Schema({
  id: { type: String, required: true },
  workspaceId: { type: String, required: true, index: true },
  filename: { type: String, required: true, maxlength: 120 },
  mimeType: { type: String, required: true, maxlength: 120 },
  size: { type: Number, required: true },
  createdAt: { type: Number, required: true },
  bytes: { type: Buffer, required: true },
}, { versionKey: false })
attachmentSchema.index({ workspaceId: 1, id: 1 }, { unique: true })

export const User = mongoose.models.TandemUser || mongoose.model('TandemUser', userSchema)
export const Workspace = mongoose.models.TandemWorkspace || mongoose.model('TandemWorkspace', workspaceSchema)
export const Comment = mongoose.models.TandemComment || mongoose.model('TandemComment', commentSchema)
export const WorkspaceState = mongoose.models.TandemWorkspaceState || mongoose.model('TandemWorkspaceState', stateSchema)
export const Version = mongoose.models.TandemVersion || mongoose.model('TandemVersion', versionSchema)
export const Attachment = mongoose.models.TandemAttachment || mongoose.model('TandemAttachment', attachmentSchema)

export function isMongoConnected() {
  return mongoose.connection.readyState === 1
}

export async function connectDatabase() {
  const uri = String(process.env.MONGODB_URI || '').trim()
  if (!uri) {
    if (process.env.NODE_ENV === 'test') return false
    throw new Error('MONGODB_URI is required. Set it in the project .env file before starting Tandem.')
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 })
  await Promise.all([User, Workspace, Comment, WorkspaceState, Version, Attachment].map((model) => model.init()))
  return true
}

export async function closeDatabase() {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect()
}
