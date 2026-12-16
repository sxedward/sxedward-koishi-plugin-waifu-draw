'use strict'

// @sxedward/koishi-plugin-waifu-draw
// Koishi v4 抽老婆插件：抽取名字 / 整数情缘 / 照片，个人统计，控制台面板与管理员命令维护名单。

const fs = require('node:fs/promises')
const path = require('node:path')
const { h, Logger, Schema } = require('koishi')
const card = require('./card')

const name = 'waifu-draw'
const logger = new Logger(name)

const DATA_DIR = path.join('data', name)
const PHOTO_DIR = path.join(DATA_DIR, 'photos')
const USERS_FILE = 'users.json'
const WIVES_FILE = 'wives.json'
const MEMBERS_FILE = 'members.json'
const TOP_COUNT = 7
const MAX_QUERY_RESULTS = 10
const MAX_PHOTO_SIZE = 12 * 1024 * 1024
// 单张图片转 base64 后会让消息体积膨胀约 1/3；QQ / OneBot 对单条消息长度有限制，
// 因此实际发送时把本地图片压到 2 MB 以内，超过则改用在线链接，避免整条消息被拒收。
const MAX_SEND_PHOTO_SIZE = 2 * 1024 * 1024
const SYNC_CONCURRENCY = 6

const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

const EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
}

const Config = Schema.object({
  admins: Schema.array(Schema.string().description('管理员用户 ID，可填 123456 或 onebot:123456。面板中也可直接增减。'))
    .default([])
    .description('管理员名单。列表中的用户可在聊天中使用老婆添加 / 老婆删除命令，并可查看老婆名单；也兼容 Koishi 权限等级 4 及以上的用户。'),

  waifus: Schema.array(Schema.object({
    name: Schema.string().required().description('老婆名字，例如：小红。名字不要重复。'),
    photo: Schema.string().required().description('照片文件名，例如：小红.jpg。推荐与名字一致并放在下方照片目录中；也支持相对应用目录的路径或 http(s) 图片 URL。'),
  }).role('table'))
    .default([])
    .description('老婆名单（面板方式维护）。增加一行即新增一位可抽取老婆，删除一行即从抽取池中移除。聊天命令增改的结果保存在 wives.json；如果这里的内容发生变化，重载时会以这里的名单为准。'),

  photoDir: Schema.string()
    .default(PHOTO_DIR)
    .description('照片存放目录（相对 Koishi 应用目录），默认 data/waifu-draw/photos。命名规则：推荐“老婆名字.jpg/png/webp/gif”，与名单中的“照片”字段一致；支持 jpg、jpeg、png、webp、gif、bmp。命令附带图片时会自动按“老婆名字.扩展名”保存到此目录。'),

  cooldown: Schema.natural()
    .min(0)
    .max(86400)
    .default(10)
    .description('抽老婆冷却时间（秒），按用户计算。0 表示不限制。'),

  dailyLimit: Schema.natural()
    .min(0)
    .max(100000)
    .default(20)
    .description('每位用户每天最多抽取次数（按自然日 00:00 重置）。0 表示不限制。'),

  adminCooldown: Schema.natural()
    .min(0)
    .max(86400)
    .description('管理员专用抽老婆冷却时间（秒），与普通用户分开计算；0 表示不限制。留空则与普通用户 CD 相同。'),

  adminDailyLimit: Schema.natural()
    .min(0)
    .max(100000)
    .description('管理员专用每日抽取次数（按自然日 00:00 重置），与普通用户分开计算；0 表示不限制。留空则与普通用户次数相同。'),

  sendPhoto: Schema.boolean()
    .default(true)
    .description('抽中时是否一并发送照片。关闭后只发送名字与情缘。'),

  cardImage: Schema.boolean()
    .default(true)
    .description('查老婆 / 老婆统计是否以图片卡片形式返回结果（信息、微博链接、公式照、资料来源都印在图上）。关闭后恢复为纯文字 + 照片。需安装绘图依赖 @napi-rs/canvas，缺失时自动回退纯文字。'),
})

function normalizeConfig(config = {}) {
  const waifus = Array.isArray(config.waifus) ? config.waifus : []
  return {
    admins: (Array.isArray(config.admins) ? config.admins : []).map((id) => String(id).trim()).filter(Boolean),
    waifus: normalizeWives(waifus),
    photoDir: String(config.photoDir || PHOTO_DIR),
    cooldown: Number.isFinite(config.cooldown) ? Math.max(0, config.cooldown) : 10,
    dailyLimit: Number.isFinite(config.dailyLimit) ? Math.max(0, config.dailyLimit) : 20,
    adminCooldown: Number.isFinite(config.adminCooldown) ? Math.max(0, config.adminCooldown) : null,
    adminDailyLimit: Number.isFinite(config.adminDailyLimit) ? Math.max(0, config.adminDailyLimit) : null,
    sendPhoto: config.sendPhoto !== false,
    cardImage: config.cardImage !== false,
  }
}

function normalizeWives(list) {
  const seen = new Set()
  const result = []
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue
    const wifeName = String(item.name || '').trim()
    if (!wifeName || seen.has(wifeName)) continue
    seen.add(wifeName)
    result.push({ name: wifeName, photo: String(item.photo || '').trim() })
  }
  return result
}

function wifeSignature(list) {
  return JSON.stringify(normalizeWives(list))
}

function emptyRecord() {
  return { wives: {}, total: 0, lastDraw: 0, day: '', dayCount: 0 }
}

function sanitizeRecord(input) {
  const record = emptyRecord()
  if (!input || typeof input !== 'object') return record
  if (input.wives && typeof input.wives === 'object' && !Array.isArray(input.wives)) {
    for (const [wifeName, value] of Object.entries(input.wives)) {
      if (!value || typeof value !== 'object') continue
      const count = Math.floor(Number(value.count) || 0)
      const rawBond = value.bond !== undefined ? value.bond : value.intimacy
      const bond = Math.floor(Number(rawBond) || 0)
      if (count <= 0) continue
      record.wives[wifeName] = { count, bond: Math.max(0, bond) }
    }
  }
  record.total = Math.max(0, Math.floor(Number(input.total) || 0))
  record.lastDraw = Math.max(0, Number(input.lastDraw) || 0)
  record.day = typeof input.day === 'string' ? input.day : ''
  record.dayCount = Math.max(0, Math.floor(Number(input.dayCount) || 0))
  return record
}

// 成员资料（来自腾讯文档「成员信息」表）的规范化与模糊查询。
function sanitizeMember(input) {
  if (!input || typeof input !== 'object') return null
  const text = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  const member = {
    name: text(input.name),
    group: text(input.group),
    weibo: text(input.weibo),
    photoUrl: text(input.photoUrl),
    photoFile: text(input.photoFile),
    remark: text(input.remark),
    status: text(input.status),
  }
  return member.name ? member : null
}

function normalizeMembers(input) {
  const list = Array.isArray(input)
    ? input
    : (input && Array.isArray(input.members) ? input.members : [])
  const result = []
  for (const item of list) {
    const member = sanitizeMember(item)
    if (member) result.push(member)
  }
  return result
}

// ——— 腾讯文档导出数据解析：兼容 members.json / API cells / CSV 三种格式 ———
const EXPORT_COLUMNS = {
  name: ['成员信息', '成员', '姓名', 'name', 'member'],
  group: ['团体名称', '团体', '所属团体', 'group'],
  weibo: ['成员微博', '微博', 'weibo'],
  photoUrl: ['最新公式照', '公式照', 'photoUrl', 'photo'],
  remark: ['备注', 'remark'],
}
const GRAY_COLORS = new Set(['FFBFBFBF', 'FFA5A5A5', 'FFD8D8D8', 'FF808080', 'FF7F7F7F'])
const BLUE_COLORS = new Set(['FF2972F4'])

function cellText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
}

// 解析一行 CSV（支持引号包裹与字段内逗号）
function parseCsvLine(line) {
  const cells = []
  let current = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { current += '"'; i += 1 } else quoted = !quoted
    } else if (char === ',' && !quoted) {
      cells.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  cells.push(current.trim())
  return cells
}

function matchColumn(header, aliases) {
  const normalized = cellText(header).toLowerCase()
  return aliases.some((alias) => normalized.includes(alias.toLowerCase()))
}

// 从腾讯文档导出的 CSV 文本解析成员（表头可变、团体列向下填充、公式照列常为空）。
function parseMembersFromCsv(text) {
  const lines = String(text || '').split(/\r?\n/).filter((line) => line.trim())
  if (lines.length < 2) throw new Error('CSV 内容不足，至少需要表头和一行数据')
  let headerIndex = -1
  for (let i = 0; i < Math.min(lines.length, 5); i += 1) {
    const cells = parseCsvLine(lines[i])
    if (cells.some((cell) => matchColumn(cell, EXPORT_COLUMNS.name))) { headerIndex = i; break }
  }
  if (headerIndex < 0) throw new Error('未找到成员表头行（应包含“成员信息”或“成员”列）')
  const header = parseCsvLine(lines[headerIndex])
  const columns = {}
  for (const [field, aliases] of Object.entries(EXPORT_COLUMNS)) {
    columns[field] = header.findIndex((cell) => matchColumn(cell, aliases))
  }
  if (columns.name < 0) throw new Error('CSV 表头中没有可识别的成员列')
  const result = []
  let currentGroup = ''
  for (const line of lines.slice(headerIndex + 1)) {
    const cells = parseCsvLine(line)
    const pick = (field) => columns[field] >= 0 ? cellText(cells[columns[field]]) : ''
    const group = pick('group')
    if (group) currentGroup = group
    const name = pick('name')
    if (!name) continue
    result.push(sanitizeMember({
      name,
      group: group || currentGroup,
      weibo: pick('weibo'),
      photoUrl: pick('photoUrl'),
      remark: pick('remark'),
    }))
  }
  return result.filter(Boolean)
}

// 从腾讯文档 API 原始 cells（get_cell_data + get_cell_style 的合并结果）解析成员。
function parseMembersFromCells(cells, styles) {
  const byPos = new Map()
  for (const cell of Array.isArray(cells) ? cells : []) {
    if (!cell || !Number.isInteger(cell.row) || !Number.isInteger(cell.col)) continue
    byPos.set(`${cell.row}:${cell.col}`, cell)
  }
  const font = new Map()
  for (const style of Array.isArray(styles) ? styles : []) {
    if (!style || !Number.isInteger(style.row) || !Number.isInteger(style.col)) continue
    font.set(`${style.row}:${style.col}`, cellText(style.font_color).toUpperCase())
  }
  const rows = [...new Set([...byPos.keys()].map((key) => Number(key.split(':')[0])))].sort((a, b) => a - b)
  const result = []
  let currentGroup = ''
  for (const row of rows) {
    if (row <= 1) continue // 跳过图例行与表头行
    const group = cellText(byPos.get(`${row}:0`)?.string_value)
    if (group) currentGroup = group
    const name = cellText(byPos.get(`${row}:1`)?.string_value)
    if (!name) continue
    const weiboCell = byPos.get(`${row}:2`) || {}
    const weibo = cellText(weiboCell.hyperlinks?.[0]?.url || weiboCell.string_value)
    const photoUrl = cellText(byPos.get(`${row}:3`)?.image_url)
    const remark = cellText(byPos.get(`${row}:6`)?.string_value)
    const color = font.get(`${row}:1`) || ''
    const status = GRAY_COLORS.has(color) ? '（已退）' : BLUE_COLORS.has(color) ? '（暂休）' : ''
    result.push(sanitizeMember({ name, group: group || currentGroup, weibo, photoUrl, remark, status }))
  }
  return result
}

// 自动识别导出数据格式：members.json / API cells / CSV。
function parseMemberExport(text) {
  const raw = String(text || '').trim()
  if (!raw) throw new Error('内容为空')
  if (raw.startsWith('{') || raw.startsWith('[')) {
    let parsed
    try { parsed = JSON.parse(raw) } catch (error) { throw new Error(`JSON 解析失败：${error.message}`) }
    const normalized = normalizeMembers(parsed)
    if (normalized.length) return { members: normalized, meta: parsed }
    if (parsed && Array.isArray(parsed.cells)) {
      const members = parseMembersFromCells(parsed.cells, parsed.styles || parsed.cellStyles)
      if (members.length) return { members, meta: parsed }
    }
    throw new Error('JSON 中没有可识别的成员记录（需含 members 数组或 cells 数组）')
  }
  const members = parseMembersFromCsv(raw)
  return { members, meta: {} }
}

// 统计与抽取记录只按「平台:用户」区分，刻意不含 guildId / channelId，
// 因此同一用户跨任意群的抽取都会汇入同一份记录（单人全局汇总，不分群）。
function userKey(session) {
  const platform = String(session.platform || 'unknown')
  const userId = String(session.userId || 'unknown')
  return `${platform}:${userId}`
}

function dayKey(timestamp = Date.now()) {
  const date = new Date(timestamp)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function isAdmin(config, session) {
  if (session.user && Number(session.user.authority) >= 4) return true
  const userId = String(session.userId || '')
  const fullId = `${session.platform || ''}:${userId}`
  return config.admins.includes(userId) || config.admins.includes(fullId)
}

function topBy(record, primary, allowed) {
  const secondary = primary === 'bond' ? 'count' : 'bond'
  return Object.entries(record.wives)
    .filter(([wifeName, value]) => value.count > 0 && (!allowed || allowed.has(wifeName)))
    .sort((a, b) => (
      b[1][primary] - a[1][primary]
      || b[1][secondary] - a[1][secondary]
      || a[0].localeCompare(b[0], 'zh-CN')
    ))
    .slice(0, TOP_COUNT)
}

function safeFileName(value) {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 60)
  return cleaned || 'waifu'
}

module.exports.name = name
module.exports.Config = Config
module.exports.usage = '发送“抽老婆”抽取老婆、情缘与照片（首次抽到会提示），发送“老婆统计”查看单人全局汇总（不分群，默认以图片卡片展示）；管理员有独立的 CD 与每日次数限制，可用“老婆添加 / 老婆删除”维护名单，用“查老婆”模糊查询成员资料（默认每人一张卡片图），用“成员资料更新”根据腾讯文档导出数据全量更新成员/团体/公式照/备注，并用“老婆同步”根据腾讯文档成员资料批量更新老婆名单与照片。'

module.exports.apply = async (ctx, rawConfig) => {
  const config = normalizeConfig(rawConfig)
  const dataDir = path.resolve(ctx.baseDir, DATA_DIR)
  const usersFile = path.join(dataDir, USERS_FILE)
  const wivesFile = path.join(dataDir, WIVES_FILE)
  const membersFile = path.join(dataDir, MEMBERS_FILE)
  const photoDir = path.isAbsolute(config.photoDir)
    ? path.resolve(config.photoDir)
    : path.resolve(ctx.baseDir, config.photoDir)

  let records = {}
  let wives = []
  let wivesSignature = ''
  let members = []
  let membersMeta = {}
  let saveTimer = null
  let saveChain = Promise.resolve()

  async function writeJson(file, value) {
    const temporary = `${file}.${process.pid}.tmp`
    await fs.writeFile(temporary, JSON.stringify(value, null, 2), 'utf8')
    await fs.rename(temporary, file)
  }

  function persistUsers() {
    saveChain = saveChain
      .then(() => writeJson(usersFile, records))
      .catch((error) => logger.warn(`保存用户数据失败：${error.message}`))
    return saveChain
  }

  function persistWives() {
    saveChain = saveChain
      .then(() => writeJson(wivesFile, { signature: wivesSignature, wives }))
      .catch((error) => logger.warn(`保存老婆名单失败：${error.message}`))
    return saveChain
  }

  function scheduleSave() {
    if (saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      void persistUsers()
    }, 300)
  }

  async function loadState() {
    try {
      const parsed = JSON.parse(await fs.readFile(usersFile, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const result = {}
        for (const [key, value] of Object.entries(parsed)) result[key] = sanitizeRecord(value)
        records = result
      }
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn(`读取用户数据失败，将使用空数据：${error.message}`)
    }

    wivesSignature = wifeSignature(config.waifus)
    try {
      const parsed = JSON.parse(await fs.readFile(wivesFile, 'utf8'))
      if (parsed && Array.isArray(parsed.wives) && parsed.signature === wivesSignature) {
        wives = normalizeWives(parsed.wives)
        return
      }
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn(`读取老婆名单失败，将使用面板名单：${error.message}`)
    }
    wives = normalizeWives(config.waifus)
    await persistWives()
  }

  async function loadMembers() {
    try {
      const parsed = JSON.parse(await fs.readFile(membersFile, 'utf8'))
      members = normalizeMembers(parsed)
      membersMeta = {
        source: String(parsed?.source || ''),
        sourceUrl: String(parsed?.sourceUrl || ''),
        notice: String(parsed?.notice || ''),
      }
      logger.info(`已加载成员资料 ${members.length} 条`)
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn(`读取成员资料失败：${error.message}`)
      members = []
      membersMeta = {}
    }
  }

  async function importMembers(text) {
    const parsed = JSON.parse(text)
    const imported = normalizeMembers(parsed)
    if (!imported.length) throw new Error('资料中没有可用的成员记录')
    await writeJson(membersFile, {
      source: String(parsed?.source || '腾讯文档「成员信息」工作表'),
      sourceUrl: String(parsed?.sourceUrl || ''),
      notice: String(parsed?.notice || ''),
      members: imported.map((member) => ({
        name: member.name,
        group: member.group,
        weibo: member.weibo,
        photoUrl: member.photoUrl,
        photoFile: member.photoFile,
        remark: member.remark,
        status: member.status,
      })),
    })
    members = imported
    membersMeta = {
      source: String(parsed?.source || ''),
      sourceUrl: String(parsed?.sourceUrl || ''),
      notice: String(parsed?.notice || ''),
    }
    return imported.length
  }

  // 根据腾讯文档导出数据全量替换成员资料：新数据优先，公式照/本地照片按成员名从旧库继承。
  async function replaceMembersFromExport(text) {
    const { members: incoming, meta } = parseMemberExport(text)
    if (!incoming.length) throw new Error('导出数据中没有可用的成员记录')

    const oldByName = new Map()
    for (const member of members) oldByName.set(member.name, member)
    const replaced = incoming.map((member) => {
      const old = oldByName.get(member.name)
      return {
        name: member.name,
        group: member.group || old?.group || '',
        weibo: member.weibo || old?.weibo || '',
        // CSV 的公式照列为空（嵌入图片不导出），继承旧库的在线公式照链接。
        photoUrl: member.photoUrl || old?.photoUrl || '',
        photoFile: member.photoFile || old?.photoFile || '',
        remark: member.remark || old?.remark || '',
        status: member.status || old?.status || '',
      }
    })

    await writeJson(membersFile, {
      source: cellText(meta?.source) || '腾讯文档「成员信息」工作表',
      sourceUrl: cellText(meta?.sourceUrl) || cellText(membersMeta.sourceUrl),
      notice: cellText(meta?.notice) || cellText(membersMeta.notice),
      members: replaced,
    })
    members = replaced
    membersMeta = {
      source: cellText(meta?.source) || '腾讯文档「成员信息」工作表',
      sourceUrl: cellText(meta?.sourceUrl) || cellText(membersMeta.sourceUrl),
      notice: cellText(meta?.notice) || cellText(membersMeta.notice),
    }

    const groups = new Set(replaced.map((member) => member.group).filter(Boolean))
    return {
      total: replaced.length,
      groups: groups.size,
      photos: replaced.filter((member) => member.photoUrl || member.photoFile).length,
      remarks: replaced.filter((member) => member.remark).length,
    }
  }

  // 解析成员资料来源：粘贴的 JSON、本地路径、http(s) 链接或附带的文件；留空时读取已有 members.json。
  async function loadMemberText(session, source) {
    let text = String(source || '').trim()
    if (!text) {
      const elements = Array.isArray(session.elements) ? session.elements : []
      const imageOrFile = elements.find((element) => element && (element.type === 'file' || element.type === 'image'))
      if (imageOrFile) {
        const attrs = imageOrFile.attrs || {}
        text = String(attrs.url || attrs.src || '').trim()
      }
    }
    if (!text) {
      try {
        text = await fs.readFile(membersFile, 'utf8')
      } catch {
        throw new Error('请粘贴 members.json 内容、给出本地文件路径 / http(s) 链接，或先把文件放到插件数据目录。')
      }
    }
    if (!/^https?:\/\//i.test(text) && !text.trimStart().startsWith('{') && !text.trimStart().startsWith('[')) {
      const file = path.isAbsolute(text) ? path.resolve(text) : path.resolve(ctx.baseDir, text)
      try {
        text = await fs.readFile(file, 'utf8')
      } catch (error) {
        throw new Error(`读取文件失败：${error.message}`)
      }
    } else if (/^https?:\/\//i.test(text)) {
      try {
        const response = await fetch(text, { signal: AbortSignal.timeout(15000) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        text = await response.text()
      } catch (error) {
        throw new Error(`下载资料失败：${error.message}`)
      }
    }
    return text
  }

  function resolveLocalPhoto(photo) {
    const value = String(photo || '').trim()
    if (!value) return null
    if (!path.isAbsolute(value) && !value.includes('/') && !value.includes('\\')) {
      return path.resolve(photoDir, value)
    }
    return path.isAbsolute(value) ? path.resolve(value) : path.resolve(ctx.baseDir, value)
  }

  async function buildPhotoElement(photo) {
    if (!config.sendPhoto) return null
    const value = String(photo || '').trim()
    if (!value) return null
    if (/^https?:\/\//i.test(value) || /^data:image\//i.test(value)) return h.image(value)

    const file = resolveLocalPhoto(value)
    if (!file) return null
    try {
      const buffer = await fs.readFile(file)
      if (!buffer.length) throw new Error('文件为空')
      if (buffer.length > MAX_SEND_PHOTO_SIZE) throw new Error(`图片超过 ${MAX_SEND_PHOTO_SIZE / 1024 / 1024} MB，base64 发送可能被 QQ 拒绝`)
      const mime = MIME_TYPES[path.extname(file).toLowerCase()] || 'image/jpeg'
      return h.image(buffer, mime)
    } catch (error) {
      logger.warn(`读取老婆照片失败（${file}）：${error.message}`)
      return h.text(`（照片发送失败：${path.basename(file)}，${error.message}）`)
    }
  }

  // 成员资料照片：优先本地照片文件，回退到在线公式照链接。
  async function buildMemberPhoto(member) {
    if (!config.sendPhoto) return null
    if (member.photoFile) {
      const local = path.resolve(photoDir, path.basename(member.photoFile))
      const relative = path.relative(photoDir, local)
      if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
        try {
          const buffer = await fs.readFile(local)
          if (buffer.length && buffer.length <= MAX_SEND_PHOTO_SIZE) {
            const mime = MIME_TYPES[path.extname(local).toLowerCase()] || 'image/jpeg'
            return h.image(buffer, mime)
          }
          logger.warn(`本地公式照过大，改用在线链接（${path.basename(local)}，${(buffer.length / 1024 / 1024).toFixed(1)} MB）`)
        } catch {
          // 本地文件不存在或读取失败时改用在线链接
        }
      }
    }
    if (/^https?:\/\//i.test(member.photoUrl) || /^data:image\//i.test(member.photoUrl)) {
      return h.image(member.photoUrl)
    }
    return null
  }

  // 读取成员照片的 buffer，供卡片图内嵌使用：本地优先，在线兜底。
  async function readMemberPhotoBuffer(member) {
    if (member.photoFile) {
      const local = path.resolve(photoDir, path.basename(member.photoFile))
      const relative = path.relative(photoDir, local)
      if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
        try {
          const buffer = await fs.readFile(local)
          if (buffer.length && buffer.length <= MAX_PHOTO_SIZE) return buffer
        } catch {
          // 本地不存在时改用在线链接
        }
      }
    }
    if (/^https?:\/\//i.test(member.photoUrl)) {
      try {
        const response = await fetch(member.photoUrl, {
          signal: AbortSignal.timeout(15000),
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KoishiWaifuDraw/1.0)' },
        })
        if (response.ok) {
          const buffer = Buffer.from(await response.arrayBuffer())
          if (buffer.length && buffer.length <= MAX_PHOTO_SIZE) return buffer
        }
      } catch {
        // 在线下载失败则卡片显示“暂无照片”
      }
    }
    return null
  }

  // 从腾讯文档公式照链接下载图片到本地照片目录。
  async function downloadMemberPhoto(member) {
    const url = String(member.photoUrl || '').trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('没有可用的在线照片链接')
    const response = await fetch(url, {
      signal: AbortSignal.timeout(20000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KoishiWaifuDraw/1.0)' },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const mime = String(response.headers.get('content-type') || '').split(';')[0].toLowerCase()
    const buffer = Buffer.from(await response.arrayBuffer())
    if (!buffer.length) throw new Error('图片内容为空')
    if (buffer.length > MAX_PHOTO_SIZE) throw new Error('图片超过 12 MB')
    const extension = EXTENSIONS[mime] || path.extname(new URL(url).pathname).toLowerCase() || '.png'
    const baseName = member.photoFile
      ? path.basename(member.photoFile, path.extname(member.photoFile))
      : `${member.group}-${member.name}${member.status}`
    const file = await uniquePhotoPath(safeFileName(baseName), extension)
    await fs.writeFile(file, buffer)
    return path.basename(file)
  }

  // 根据已加载的成员资料重建老婆名单：本地照片优先，缺失时下载在线公式照。
  async function syncWivesFromMembers() {
    const stats = { total: 0, local: 0, downloaded: 0, failed: 0, noPhoto: 0 }
    const seen = new Set()
    const tasks = []
    for (const member of members) {
      const baseName = String(member.name || '').trim()
      if (!baseName) continue
      let wifeName = baseName
      if (seen.has(wifeName)) wifeName = `${baseName}（${member.group || '其他'}）`
      let index = 2
      while (seen.has(wifeName)) wifeName = `${baseName}（${member.group || '其他'}${index++}）`
      seen.add(wifeName)
      tasks.push({ member, wifeName })
    }

    const results = new Array(tasks.length)
    for (let offset = 0; offset < tasks.length; offset += SYNC_CONCURRENCY) {
      const chunk = tasks.slice(offset, offset + SYNC_CONCURRENCY)
      const built = await Promise.all(chunk.map(async ({ member, wifeName }) => {
        let photo = ''
        if (member.photoFile) {
          const local = path.resolve(photoDir, path.basename(member.photoFile))
          const relative = path.relative(photoDir, local)
          if (!relative.startsWith('..') && !path.isAbsolute(relative) && await fileExists(local)) {
            photo = path.basename(local)
            stats.local += 1
          }
        }
        if (!photo && /^https?:\/\//i.test(member.photoUrl)) {
          try {
            photo = await downloadMemberPhoto(member)
            stats.downloaded += 1
          } catch (error) {
            logger.warn(`同步照片失败（${member.name}）：${error.message}`)
            stats.failed += 1
            photo = member.photoUrl
          }
        }
        if (!photo) stats.noPhoto += 1
        return { name: wifeName, photo }
      }))
      built.forEach((wife, index) => { results[offset + index] = wife })
    }

    wives = results.filter(Boolean)
    await persistWives()
    stats.total = wives.length
    return stats
  }

  async function fileExists(file) {
    try {
      await fs.access(file)
      return true
    } catch {
      return false
    }
  }

  async function uniquePhotoPath(baseName, extension) {
    let candidate = path.join(photoDir, `${baseName}${extension}`)
    let index = 2
    while (await fileExists(candidate)) {
      candidate = path.join(photoDir, `${baseName}-${index}${extension}`)
      index += 1
    }
    return candidate
  }

  async function saveAttachedPhoto(element, wifeName) {
    const attrs = element?.attrs || {}
    const source = String(attrs.url || attrs.src || '').trim()
    if (!source) throw new Error('消息中没有可用的图片链接')

    let buffer
    let mime = ''
    const dataMatch = source.match(/^data:image\/([^;,]+);base64,([\s\S]+)$/i)
    if (dataMatch) {
      mime = `image/${dataMatch[1].toLowerCase()}`
      buffer = Buffer.from(dataMatch[2], 'base64')
    } else if (/^https?:\/\//i.test(source)) {
      const response = await fetch(source, {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KoishiWaifuDraw/1.0)' },
      })
      if (!response.ok) throw new Error(`图片下载失败：HTTP ${response.status}`)
      mime = String(response.headers.get('content-type') || '').split(';')[0].toLowerCase()
      buffer = Buffer.from(await response.arrayBuffer())
    } else {
      throw new Error('不支持的图片来源，请附带图片或填写文件名 / http(s) 链接')
    }

    if (!buffer.length) throw new Error('图片内容为空')
    if (buffer.length > MAX_PHOTO_SIZE) throw new Error('图片超过 12 MB')
    const extension = EXTENSIONS[mime] || path.extname(source.split(';')[0]).toLowerCase() || '.jpg'
    const file = await uniquePhotoPath(safeFileName(wifeName), extension)
    await fs.writeFile(file, buffer)
    return path.basename(file)
  }

  async function tryDeletePhoto(photo) {
    const value = String(photo || '').trim()
    if (!value) return ''
    if (/^https?:\/\//i.test(value) || /^data:image\//i.test(value)) return '（照片是链接，未删除文件）'

    const file = resolveLocalPhoto(value)
    if (!file) return ''
    const relative = path.relative(photoDir, file)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return '（照片不在插件照片目录内，未删除文件）'
    try {
      await fs.unlink(file)
      return '，并已删除对应照片文件'
    } catch (error) {
      return `（照片文件删除失败：${error.message}）`
    }
  }

  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(photoDir, { recursive: true })
  await loadState()
  await loadMembers()

  ctx.on('dispose', async () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
      await persistUsers()
    }
    await saveChain
  })

  ctx.command('抽老婆', '抽取一位老婆，显示名字、情缘和照片')
    .alias('waifu.draw')
    .action(async ({ session }) => {
      const key = userKey(session)
      const record = records[key] || (records[key] = emptyRecord())
      const now = Date.now()
      const today = dayKey(now)

      if (record.day !== today) {
        record.day = today
        record.dayCount = 0
        scheduleSave()
      }

      const admin = isAdmin(config, session)
      const cooldown = admin && config.adminCooldown !== null ? config.adminCooldown : config.cooldown
      const dailyLimit = admin && config.adminDailyLimit !== null ? config.adminDailyLimit : config.dailyLimit

      if (cooldown > 0 && record.lastDraw > 0) {
        const remaining = Math.ceil((cooldown * 1000 - (now - record.lastDraw)) / 1000)
        if (remaining > 0) return `抽老婆冷却中，还需等待 ${remaining} 秒。`
      }

      if (dailyLimit > 0 && record.dayCount >= dailyLimit) {
        return `今天的 ${dailyLimit} 次抽取机会已用完，明天 00:00 后再来吧。`
      }

      if (!wives.length) return '管理员还没有添加老婆，请让管理员在插件面板或使用“老婆添加”命令添加。'

      const wife = wives[Math.floor(Math.random() * wives.length)]
      const bond = 1 + Math.floor(Math.random() * 100)
      const isFirst = !record.wives[wife.name] || record.wives[wife.name].count <= 0
      const own = record.wives[wife.name] || (record.wives[wife.name] = { count: 0, bond: 0 })
      own.count += 1
      own.bond += bond
      record.total += 1
      record.lastDraw = now
      record.dayCount += 1
      scheduleSave()

      const text = [
        `抽到了：${wife.name}`,
        `情缘：${bond}%`,
        `累计情缘：${own.bond}%　累计次数：${own.count} 次`,
        ...(isFirst ? [`★ 首次抽到「${wife.name}」！`] : []),
      ].join('\n')

      const elements = [h.text(text)]
      if (wife.photo) {
        const photoElement = await buildPhotoElement(wife.photo)
        if (photoElement) elements.push(photoElement)
      }
      return elements
    })

  ctx.command('老婆统计', '查询我的老婆数量、占比以及情缘 / 次数前 7 名（单人全局汇总，不分群）')
    .alias('waifu.stats')
    .alias('我的老婆')
    .action(async ({ session }) => {
      // 单人全局汇总：只看当前用户自己的记录，且该记录跨所有群合并（键不含群 ID）。
      const record = records[userKey(session)] || emptyRecord()
      const allowed = new Set(wives.map((wife) => wife.name))
      const owned = Object.entries(record.wives)
        .filter(([wifeName, value]) => value.count > 0 && allowed.has(wifeName))
        .length
      const percent = wives.length > 0 ? (owned / wives.length * 100).toFixed(2) : '0.00'
      const byBond = topBy(record, 'bond', allowed)
      const byCount = topBy(record, 'count', allowed)

      if (config.cardImage && card.available) {
        try {
          const buffer = await card.buildStatsCard({
            owned,
            totalWives: wives.length,
            percent,
            totalDraws: record.total,
            byBond: byBond.map(([wifeName, value]) => [wifeName, value.bond]),
            byCount: byCount.map(([wifeName, value]) => [wifeName, value.count]),
          })
          if (buffer) return h.image(buffer, 'image/png')
        } catch (error) {
          logger.warn(`生成老婆统计卡片失败，回退纯文字：${error.message}`)
        }
      }

      const lines = [
        '【老婆统计】（单人全局汇总，不分群）',
        `老婆数量：${owned} / ${wives.length}`,
        `已有占比：${percent}%（小数保留两位）`,
        `累计抽取：${record.total} 次`,
      ]

      lines.push('', '累计情缘 TOP7：')
      if (byBond.length) {
        byBond.forEach(([wifeName, value], index) => {
          lines.push(`${index + 1}. ${wifeName}　${value.bond}%`)
        })
      } else {
        lines.push('暂无记录，快去抽老婆吧。')
      }

      lines.push('', '累计次数 TOP7：')
      if (byCount.length) {
        byCount.forEach(([wifeName, value], index) => {
          lines.push(`${index + 1}. ${wifeName}　${value.count} 次`)
        })
      } else {
        lines.push('暂无记录，快去抽老婆吧。')
      }

      return lines.join('\n')
    })

  ctx.command('老婆名单', '查看当前可抽取的老婆名单（仅管理员）', { authority: 1 })
    .alias('waifu.list')
    .action(({ session }) => {
      if (!isAdmin(config, session)) return '只有插件面板中设置的管理员可以查看老婆名单。'
      if (!wives.length) return '当前老婆名单为空，请在插件面板或使用“老婆添加”命令添加。'
      return [
        `当前老婆名单（共 ${wives.length} 位）：`,
        ...wives.map((wife, index) => `${index + 1}. ${wife.name}　照片：${wife.photo || '（未设置）'}`),
        '',
        `照片目录：${photoDir}`,
      ].join('\n')
    })

  ctx.command('老婆添加 <name> [photo]', '管理员添加老婆及照片（可直接在消息中附带图片）')
    .alias('waifu.add')
    .action(async ({ session }, nameValue, photoValue) => {
      if (!isAdmin(config, session)) return '只有插件面板中设置的管理员可以添加老婆。'
      const wifeName = String(nameValue || '').trim()
      if (!wifeName) return '请提供老婆名字，例如：老婆添加 小红 小红.jpg'
      if (wives.some((wife) => wife.name === wifeName)) return `“${wifeName}”已经在名单中了。`

      let photo = String(photoValue || '').trim()
      if (!photo) {
        const elements = Array.isArray(session.elements) ? session.elements : []
        const image = elements.find((element) => element && (element.type === 'image' || element.type === 'img'))
        if (!image) return '请提供照片文件名 / http(s) 图片链接，或在消息中附带一张图片。'
        try {
          photo = await saveAttachedPhoto(image, wifeName)
        } catch (error) {
          return `保存图片失败：${error.message}`
        }
      }

      wives.push({ name: wifeName, photo })
      await persistWives()
      return `已添加老婆“${wifeName}”，照片：${photo}\n当前共 ${wives.length} 位。`
    })

  ctx.command('老婆删除 <name>', '管理员删除老婆及对应照片')
    .alias('waifu.remove')
    .option('keep', '-k 保留照片文件，只从名单中移除')
    .action(async ({ session, options }, nameValue) => {
      if (!isAdmin(config, session)) return '只有插件面板中设置的管理员可以删除老婆。'
      const wifeName = String(nameValue || '').trim()
      const index = wives.findIndex((wife) => wife.name === wifeName)
      if (index < 0) return `名单中没有“${wifeName}”。`

      const [removed] = wives.splice(index, 1)
      await persistWives()
      const photoNote = options?.keep ? '（已保留照片文件）' : await tryDeletePhoto(removed.photo)
      return `已删除老婆“${wifeName}”${photoNote}\n当前共 ${wives.length} 位。`
    })

  ctx.command('查老婆 <keyword>', '管理员模糊查询成员资料：名字 / 团体 / 公式照 / 微博 / 备注')
    .alias('waifu.query')
    .action(async ({ session }, keyword) => {
      if (!isAdmin(config, session)) return '只有插件面板中设置的管理员可以查询成员资料。'
      const query = String(keyword || '').trim().toLowerCase()
      if (!query) return '请提供查询关键词，例如：查老婆 Moshi'
      if (!members.length) {
        return `成员资料库为空。请把 members.json 放到 ${membersFile} 后重启插件，或用“查老婆导入”命令导入。`
      }

      const matched = members.filter((member) => (
        member.name.toLowerCase().includes(query)
        || member.group.toLowerCase().includes(query)
        || member.remark.toLowerCase().includes(query)
        || member.weibo.toLowerCase().includes(query)
      ))

      if (!matched.length) return `没有找到与“${keyword}”相关的成员。`
      const shown = matched.slice(0, MAX_QUERY_RESULTS)
      const sourceLine = membersMeta.sourceUrl || membersMeta.source || '腾讯文档「成员信息」工作表'

      // 卡片模式：每位成员一张图（信息、微博、公式照、来源都在图里），只发一条消息。
      // 依赖绘图库不可用或生成失败时，回退到逐条文字 + 照片。
      const useCard = config.cardImage && card.available
      const cards = []
      if (useCard) {
        for (const member of shown) {
          try {
            const photoBuffer = await readMemberPhotoBuffer(member)
            const buffer = await card.buildMemberCard(member, sourceLine, photoBuffer)
            if (buffer) cards.push({ member, element: h.image(buffer, 'image/png') })
          } catch (error) {
            logger.warn(`生成查老婆卡片失败，将回退文字（${member.name}）：${error.message}`)
          }
        }
      }
      // 部分生成失败时全部回退，保证结果形态一致。
      const allCards = cards.length === shown.length

      // 没有 session.send 的环境（如测试 mock）退化为返回元素数组。
      if (typeof session.send !== 'function') {
        const results = []
        for (const member of shown) {
          if (allCards) {
            results.push(cards.find((item) => item.member === member).element)
            continue
          }
          const lines = [
            `【${member.name}${member.status}】`,
            `所属团体：${member.group || '—'}`,
            `微博：${member.weibo || '—'}`,
            `备注：${member.remark || '—'}`,
          ]
          results.push(h.text(lines.join('\n')))
          const photo = await buildMemberPhoto(member)
          if (photo) results.push(photo)
        }
        if (matched.length > shown.length) {
          results.push(h.text(`……还有 ${matched.length - shown.length} 位匹配成员，请提供更精确的关键词。`))
        }
        // 卡片已把来源印在图上；纯文字模式仍需单独发送。
        if (!allCards) {
          results.push(h.text(`资料来源：${sourceLine}\n（数据版权归原作者及所属团体所有）`))
        }
        return results
      }

      for (const member of shown) {
        if (allCards) {
          await session.send(cards.find((item) => item.member === member).element)
          continue
        }
        const lines = [
          `【${member.name}${member.status}】`,
          `所属团体：${member.group || '—'}`,
          `微博：${member.weibo || '—'}`,
          `备注：${member.remark || '—'}`,
        ]
        await session.send(lines.join('\n'))
        const photo = await buildMemberPhoto(member)
        if (photo) await session.send(photo)
      }
      if (matched.length > shown.length) {
        await session.send(`……还有 ${matched.length - shown.length} 位匹配成员，请提供更精确的关键词。`)
      }
      // 卡片已把来源印在图上；纯文字模式仍需单独发送。
      if (!allCards) {
        await session.send(`资料来源：${sourceLine}\n（数据版权归原作者及所属团体所有）`)
      }
    })

  ctx.command('查老婆导入 [source]', '管理员导入或重载成员资料（粘贴 JSON，或提供本地文件路径 / http(s) 链接）')
    .alias('waifu.import')
    .action(async ({ session }, source) => {
      if (!isAdmin(config, session)) return '只有插件面板中设置的管理员可以导入成员资料。'
      let text
      try {
        text = await loadMemberText(session, source)
      } catch (error) {
        return error.message
      }

      try {
        const count = await importMembers(text)
        return `已导入成员资料 ${count} 条，保存在 ${membersFile}。`
      } catch (error) {
        return `导入失败：${error.message}`
      }
    })

  ctx.command('成员资料更新 [来源]', '管理员根据腾讯文档导出数据全量更新成员、团体、公式照与备注（支持 JSON / CSV / API cells）')
    .alias('waifu.update')
    .action(async ({ session }, source) => {
      if (!isAdmin(config, session)) return '只有插件面板中设置的管理员可以更新成员资料。'
      let text
      try {
        text = await loadMemberText(session, source)
      } catch (error) {
        return error.message
      }

      try {
        const stats = await replaceMembersFromExport(text)
        return [
          `已根据腾讯文档导出数据全量更新成员资料，保存在 ${membersFile}。`,
          `成员 ${stats.total} 位，团体 ${stats.groups} 个，有公式照 ${stats.photos} 位，有备注 ${stats.remarks} 位。`,
          '公式照与本地照片按成员名从旧资料继承；新数据会完全替换旧成员名单（旧库中不在新数据里的成员会被移除），但用户抽取记录不受影响。',
        ].join('\n')
      } catch (error) {
        return `更新失败：${error.message}`
      }
    })

  ctx.command('老婆同步 [source]', '管理员根据腾讯文档成员资料批量更新老婆名单与照片')
    .alias('waifu.sync')
    .action(async ({ session }, source) => {
      if (!isAdmin(config, session)) return '只有插件面板中设置的管理员可以同步老婆资料。'
      if (source && String(source).trim()) {
        let text
        try {
          text = await loadMemberText(session, source)
        } catch (error) {
          return `读取成员资料失败：${error.message}`
        }
        try {
          const count = await importMembers(text)
          logger.info(`同步前已导入成员资料 ${count} 条`)
        } catch (error) {
          return `导入成员资料失败：${error.message}`
        }
      }
      if (!members.length) {
        return `成员资料库为空。请先导入腾讯文档导出的 members.json（可用“查老婆导入”命令），再执行“老婆同步”。`
      }

      const stats = await syncWivesFromMembers()
      return [
        `已根据腾讯文档成员资料同步老婆名单，共 ${stats.total} 位。`,
        `照片：本地已有 ${stats.local} 张，新下载 ${stats.downloaded} 张，下载失败 ${stats.failed} 张（改用在线链接），无照片 ${stats.noPhoto} 位。`,
        `名单已覆盖写入 ${wivesFile}，照片保存在 ${photoDir}。`,
        '提示：同步会覆盖当前老婆名单；用户已有的抽取记录会保留，但已不在名单中的老婆不会计入统计。',
      ].join('\n')
    })

  logger.info(`已加载，照片目录：${photoDir}，老婆数量：${wives.length}，成员资料：${members.length} 条`)
}
