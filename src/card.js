'use strict'

// 卡片图生成：把「查老婆 / 老婆统计」的结果渲染成一张 PNG，信息、微博链接、公式照、来源都在图里。
// 依赖 @napi-rs/canvas（预编译二进制，无需系统图形库）；若不可用则由调用方回退纯文字。

const path = require('node:path')

let api = null
try {
  api = require('@napi-rs/canvas')
} catch {
  api = null
}

const available = !!(api && api.createCanvas)
const FONT_REGULAR = 'WaifuSans'
const FONT_MEDIUM = 'WaifuSansMedium'
let fontReady = false

const C = {
  bg: '#f2f4f7',
  card: '#ffffff',
  accent: '#ff6b81',
  accent2: '#ff9a8b',
  title: '#1f2329',
  text: '#30343b',
  muted: '#8b919b',
  line: '#eceef1',
  chip: '#fff0f2',
  photoBg: '#eef0f3',
}

function registerFonts() {
  if (fontReady || !available) return fontReady
  try {
    const dir = path.join(__dirname, 'fonts')
    api.GlobalFonts.registerFromPath(path.join(dir, 'SourceHanSansCN-Regular-subset.otf'), FONT_REGULAR)
    api.GlobalFonts.registerFromPath(path.join(dir, 'SourceHanSansCN-Medium-subset.otf'), FONT_MEDIUM)
    fontReady = true
  } catch {
    fontReady = false
  }
  return fontReady
}

function font(size, weight) {
  if (weight === 'bold') return `bold ${size}px ${fontReady ? FONT_MEDIUM : 'sans-serif'}`
  return `${size}px ${fontReady ? FONT_REGULAR : 'sans-serif'}`
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

function wrapText(ctx, text, maxWidth) {
  const lines = []
  let current = ''
  for (const char of String(text == null ? '' : text)) {
    if (char === '\n') {
      lines.push(current)
      current = ''
      continue
    }
    const next = current + char
    if (ctx.measureText(next).width > maxWidth && current) {
      lines.push(current)
      current = char
    } else {
      current = next
    }
  }
  if (current) lines.push(current)
  return lines.length ? lines : ['']
}

async function fitImage(photoBuffer) {
  if (!photoBuffer || !available) return null
  try {
    return await api.loadImage(photoBuffer)
  } catch {
    return null
  }
}

function drawPhoto(ctx, image, x, y, boxW, boxH) {
  ctx.save()
  roundRect(ctx, x, y, boxW, boxH, 14)
  ctx.clip()
  if (image) {
    const scale = Math.max(boxW / image.width, boxH / image.height)
    const w = image.width * scale
    const h = image.height * scale
    ctx.drawImage(image, x + (boxW - w) / 2, y + (boxH - h) / 2, w, h)
  } else {
    ctx.fillStyle = C.photoBg
    ctx.fillRect(x, y, boxW, boxH)
    ctx.fillStyle = C.muted
    ctx.font = font(20)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('暂无照片', x + boxW / 2, y + boxH / 2)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
  }
  ctx.restore()
}

// 生成「查老婆」单人卡片图。
async function buildMemberCard(member, sourceLine, photoBuffer) {
  if (!available) return null
  registerFonts()
  const W = 760
  const PAD = 34
  const PHOTO_W = 250
  const PHOTO_H = 350
  const INFO_X = PAD + PHOTO_W + 30
  const INFO_W = W - PAD * 2 - PHOTO_W - 30
  const HEADER_H = 104

  const measure = api.createCanvas(2, 2).getContext('2d')
  measure.font = font(22)
  const groupLines = wrapText(measure, `所属团体：${member.group || '—'}`, INFO_W)
  const weiboLines = wrapText(measure, `微博：${member.weibo || '—'}`, INFO_W)
  measure.font = font(20)
  const remarkLines = wrapText(measure, `备注：${member.remark || '—'}`, INFO_W)
  measure.font = font(18)
  const sourceLines = wrapText(measure, `资料来源：${sourceLine}`, W - PAD * 2)
  const infoH = groupLines.length * 34 + 18 + weiboLines.length * 34 + 18 + remarkLines.length * 32
  const bodyH = Math.max(PHOTO_H, infoH)
  const sourceH = sourceLines.length * 26 + 40
  const H = HEADER_H + 30 + bodyH + 30 + sourceH + 28

  const canvas = api.createCanvas(W, H)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = C.bg
  ctx.fillRect(0, 0, W, H)
  ctx.fillStyle = C.card
  roundRect(ctx, 16, 16, W - 32, H - 32, 22)
  ctx.fill()

  // 顶部标题条（上部圆角）
  ctx.save()
  roundRect(ctx, 16, 16, W - 32, HEADER_H + 20, 22)
  ctx.clip()
  const gradient = ctx.createLinearGradient(16, 16, W - 16, HEADER_H)
  gradient.addColorStop(0, C.accent)
  gradient.addColorStop(1, C.accent2)
  ctx.fillStyle = gradient
  ctx.fillRect(16, 16, W - 32, HEADER_H)
  ctx.restore()

  ctx.fillStyle = '#ffffff'
  ctx.font = font(38, 'bold')
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(String(member.name || '').slice(0, 18), PAD, 74)
  ctx.font = font(18)
  ctx.fillStyle = 'rgba(255,255,255,0.9)'
  ctx.textAlign = 'right'
  ctx.fillText('成员资料卡', W - PAD, 72)
  ctx.textAlign = 'left'

  const status = String(member.status || '').trim()
  if (status) {
    ctx.font = font(20, 'bold')
    const chipW = ctx.measureText(status).width + 28
    ctx.fillStyle = 'rgba(255,255,255,0.95)'
    roundRect(ctx, PAD, 88, chipW, 32, 16)
    ctx.fill()
    ctx.fillStyle = C.accent
    ctx.fillText(status, PAD + 14, 110)
  }

  const bodyTop = HEADER_H + 30
  const image = await fitImage(photoBuffer)
  drawPhoto(ctx, image, PAD, bodyTop, PHOTO_W, PHOTO_H)

  let y = bodyTop + 34
  ctx.font = font(22)
  ctx.fillStyle = C.text
  for (const line of groupLines) { ctx.fillText(line, INFO_X, y); y += 34 }
  y += 18
  ctx.font = font(22)
  for (const line of weiboLines) { ctx.fillText(line, INFO_X, y); y += 34 }
  y += 18
  ctx.font = font(20)
  ctx.fillStyle = C.muted
  for (const line of remarkLines) { ctx.fillText(line, INFO_X, y); y += 32 }

  const sourceTop = bodyTop + bodyH + 30
  ctx.strokeStyle = C.line
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(PAD, sourceTop - 6)
  ctx.lineTo(W - PAD, sourceTop - 6)
  ctx.stroke()
  ctx.font = font(18)
  ctx.fillStyle = C.muted
  y = sourceTop + 24
  for (const line of sourceLines) { ctx.fillText(line, PAD, y); y += 26 }
  ctx.fillText('（数据版权归原作者及所属团体所有）', PAD, y + 22)

  return canvas.toBuffer('image/png')
}

// 生成「老婆统计」汇总图。
async function buildStatsCard(data) {
  if (!available) return null
  registerFonts()
  const W = 760
  const H = 1120
  const PAD = 34
  const canvas = api.createCanvas(W, H)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = C.bg
  ctx.fillRect(0, 0, W, H)
  ctx.fillStyle = C.card
  roundRect(ctx, 16, 16, W - 32, H - 32, 22)
  ctx.fill()

  ctx.save()
  roundRect(ctx, 16, 16, W - 32, 130, 22)
  ctx.clip()
  const gradient = ctx.createLinearGradient(16, 16, W - 16, 110)
  gradient.addColorStop(0, '#ff6b81')
  gradient.addColorStop(1, '#ffb199')
  ctx.fillStyle = gradient
  ctx.fillRect(16, 16, W - 32, 110)
  ctx.restore()
  ctx.fillStyle = '#ffffff'
  ctx.font = font(38, 'bold')
  ctx.fillText('老婆统计', PAD, 78)
  ctx.font = font(18)
  ctx.fillStyle = 'rgba(255,255,255,0.92)'
  ctx.fillText('单人全局汇总 · 不分群', PAD, 108)

  const blocks = [
    { label: '老婆数量', value: `${data.owned} / ${data.totalWives}` },
    { label: '已有占比', value: `${data.percent}%` },
    { label: '累计抽取', value: `${data.totalDraws}` },
  ]
  const blockW = (W - PAD * 2 - 40) / 3
  blocks.forEach((block, index) => {
    const x = PAD + index * (blockW + 20)
    ctx.fillStyle = '#fff6f7'
    roundRect(ctx, x, 150, blockW, 116, 16)
    ctx.fill()
    ctx.fillStyle = C.muted
    ctx.font = font(18)
    ctx.fillText(block.label, x + 20, 186)
    ctx.fillStyle = C.accent
    ctx.font = font(32, 'bold')
    ctx.fillText(String(block.value).slice(0, 12), x + 20, 234)
  })

  function drawRank(title, rows, topY, suffix) {
    ctx.fillStyle = C.title
    ctx.font = font(24, 'bold')
    ctx.fillText(title, PAD, topY)
    ctx.strokeStyle = C.line
    ctx.beginPath()
    ctx.moveTo(PAD, topY + 14)
    ctx.lineTo(W - PAD, topY + 14)
    ctx.stroke()
    let y = topY + 56
    if (!rows.length) {
      ctx.fillStyle = C.muted
      ctx.font = font(20)
      ctx.fillText('暂无记录，快去抽老婆吧。', PAD, y)
      return
    }
    rows.forEach(([name, value], index) => {
      const medal = ['①', '②', '③'][index] || `${index + 1}.`
      ctx.fillStyle = index < 3 ? C.accent : C.muted
      ctx.font = font(22, 'bold')
      ctx.fillText(medal, PAD, y)
      ctx.fillStyle = C.text
      ctx.font = font(22)
      ctx.fillText(String(name).slice(0, 16), PAD + 52, y)
      ctx.fillStyle = index < 3 ? C.accent : C.muted
      ctx.textAlign = 'right'
      ctx.fillText(`${value}${suffix}`, W - PAD, y)
      ctx.textAlign = 'left'
      y += 46
    })
  }

  drawRank('累计情缘 TOP7', data.byBond, 320, '%')
  drawRank('累计次数 TOP7', data.byCount, 740, ' 次')

  ctx.fillStyle = C.muted
  ctx.font = font(17)
  ctx.fillText('统计口径：单人跨群合并 · 数据来自本地抽取记录', PAD, H - 46)

  return canvas.toBuffer('image/png')
}

module.exports = { available, buildMemberCard, buildStatsCard }
