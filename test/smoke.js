'use strict'

// 不依赖真实 Koishi 的冒烟测试：用最小 mock 模拟 Koishi 的 Schema / Logger / h / Context。
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

class MockSchema {
  constructor(type, value) {
    this.type = type
    this.value = value
  }

  static string() { return new MockSchema('string') }
  static number() { return new MockSchema('number') }
  static natural() { return new MockSchema('number') }
  static boolean() { return new MockSchema('boolean') }
  static object(value = {}) { return new MockSchema('object', value) }
  static array(value) { return new MockSchema('array', value) }

  default(value) { this.defaultValue = value; return this }
  description(value) { this.descriptionValue = value; return this }
  required() { this.requiredValue = true; return this }
  role(value) { this.roleValue = value; return this }
  min() { return this }
  max() { return this }
}

const mockKoishi = {
  Schema: MockSchema,
  Logger: class Logger {
    info() {}
    warn(message) { this.lastWarning = message }
  },
  h: {
    text: (content) => ({ type: 'text', attrs: { content } }),
    image: (src, mime) => ({ type: 'image', attrs: { url: src, mime } }),
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'koishi') return mockKoishi
  return originalLoad.call(this, request, parent, isMain)
}
const plugin = require('../src/index.js')
Module._load = originalLoad

function createContext(baseDir) {
  const commands = new Map()
  const dispose = []
  const context = {
    baseDir,
    command(definition, description, options) {
      const commandName = definition.split(/\s+/)[0]
      const command = {
        definition,
        description,
        options,
        aliases: [],
        optionsList: [],
        handler: null,
        alias(...names) { this.aliases.push(...names); return this },
        option(name, description) { this.optionsList.push({ name, description }); return this },
        action(handler) { this.handler = handler; return this },
      }
      commands.set(commandName, command)
      return command
    },
    on(event, handler) {
      if (event === 'dispose') dispose.push(handler)
    },
  }
  return { context, commands, dispose }
}

function session(userId = '10001', platform = 'onebot', authority = 1) {
  const result = { userId, platform, user: { authority } }
  result.enableSend = () => {
    result.sent = []
    result.send = async (message) => { result.sent.push(message); return message }
    return result
  }
  return result
}

function textOf(result) {
  const items = Array.isArray(result) ? result : [result]
  return items.map((item) => (typeof item === 'string' ? item : item.attrs?.content || '')).join('\n')
}

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

const baseConfig = {
  admins: ['10001'],
  waifus: [
    { name: '小红', photo: '小红.jpg' },
    { name: '小美', photo: '小美.png' },
  ],
  photoDir: 'data/waifu-draw/photos',
  cooldown: 0,
  dailyLimit: 0,
  sendPhoto: true,
  cardImage: false,
}

async function prepare(baseDir, config = baseConfig) {
  await fs.mkdir(path.join(baseDir, 'data', 'waifu-draw', 'photos'), { recursive: true })
  await fs.writeFile(path.join(baseDir, 'data', 'waifu-draw', 'photos', '小红.jpg'), Buffer.from('fake-jpeg'))
  await fs.writeFile(path.join(baseDir, 'data', 'waifu-draw', 'photos', '小美.png'), Buffer.from('fake-png'))
  const { context, commands, dispose } = createContext(baseDir)
  await plugin.apply(context, config)
  return { commands, dispose }
}

async function run() {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-test-'))
  try {
    const { commands, dispose } = await prepare(baseDir)
    assert.deepEqual([...commands.keys()], ['抽老婆', '老婆统计', '老婆名单', '老婆添加', '老婆删除', '查老婆', '查老婆导入', '成员资料更新', '老婆同步'])

    const draw = commands.get('抽老婆').handler
    const stats = commands.get('老婆统计').handler
    const list = commands.get('老婆名单').handler

    // 抽 40 次，两种老婆都覆盖到；检查情缘格式和照片元素。
    const seen = new Set()
    for (let index = 0; index < 40; index += 1) {
      const result = await draw({ session: session() })
      assert.ok(Array.isArray(result), '抽老婆应返回消息元素数组')
      assert.match(textOf(result), /抽到了：(小红|小美)/)
      const match = textOf(result).match(/^情缘：(\d+)%$/m)
      assert.ok(match, '应显示整数情缘')
      assert.ok(Number(match[1]) >= 1 && Number(match[1]) <= 100, '情缘必须在 1~100 之间')
      assert.equal(result.filter((item) => item.type === 'image').length, 1, '应附带一张照片')
      seen.add(textOf(result).match(/抽到了：(.+)/)[1])
    }
    assert.equal(seen.size, 2, '随机抽取应覆盖两位老婆')

    // 统计：数量、两位小数占比、两个 TOP7 排行。
    const statsText = textOf(await stats({ session: session() }))
    assert.match(statsText, /老婆数量：2 \/ 2/)
    assert.match(statsText, /已有占比：100\.00%/)
    assert.match(statsText, /累计情缘 TOP7：/)
    assert.match(statsText, /累计次数 TOP7：/)
    assert.match(statsText, /小红　\d+%/)
    assert.match(statsText, /小美　\d+ 次/)
    assert.match(statsText, /单人全局汇总，不分群/)

    // 首次抽到提示：只用一位老婆，第一次必提示、第二次不再提示。
    const firstDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-first-'))
    const firstConfig = { ...baseConfig, waifus: [{ name: '唯一', photo: '小红.jpg' }] }
    const first = await prepare(firstDir, firstConfig)
    const firstDraw = first.commands.get('抽老婆').handler
    const firstResult = textOf(await firstDraw({ session: session() }))
    assert.match(firstResult, /★ 首次抽到「唯一」！/, '首次抽到应给出提示')
    const secondResult = textOf(await firstDraw({ session: session() }))
    assert.doesNotMatch(secondResult, /首次抽到/, '重复抽到同一老婆不应再提示')
    // 另一用户首次抽到仍应提示（提示按用户自己计算）。
    assert.match(textOf(await firstDraw({ session: session('20002', 'onebot', 1) })), /★ 首次抽到「唯一」！/)

    // 跨群汇总：同一用户在不同群抽，统计应合并为一份（不分群）。
    const crossDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-cross-'))
    const cross = await prepare(crossDir, firstConfig)
    const crossDraw = cross.commands.get('抽老婆').handler
    const groupA = { ...session(), guildId: 'group-a' }
    const groupB = { ...session(), guildId: 'group-b' }
    await crossDraw({ session: groupA })
    await crossDraw({ session: groupB })
    const crossStats = textOf(await cross.commands.get('老婆统计').handler({ session: session() }))
    assert.match(crossStats, /累计抽取：2 次/, '不同群的抽取应合并到同一用户统计')

    // 权限：管理员可看名单，普通用户不可看。
    assert.match(textOf(list({ session: session() })), /当前老婆名单（共 2 位）/)
    const denied = textOf(list({ session: session('99999', 'onebot', 1) }))
    assert.match(denied, /只有插件面板中设置的管理员/)
    assert.match(textOf(list({ session: session('99999', 'onebot', 4) })), /照片目录：/)

    // 持久化：卸载后重新加载，统计保留。
    await Promise.all(dispose.map((handler) => handler()))
    const reloaded = await prepare(baseDir)
    const reloadedStats = textOf(await reloaded.commands.get('老婆统计').handler({ session: session() }))
    assert.match(reloadedStats, /累计抽取：40 次/)

    // CD 限制。
    const cdDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-cd-'))
    const cdConfig = { ...baseConfig, cooldown: 3600, dailyLimit: 0 }
    const cd = await prepare(cdDir, cdConfig)
    await cd.commands.get('抽老婆').handler({ session: session() })
    const cdBlocked = textOf(await cd.commands.get('抽老婆').handler({ session: session() }))
    assert.match(cdBlocked, /冷却中，还需等待 \d+ 秒/)

    // 每日次数限制。
    const limitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-limit-'))
    const limitConfig = { ...baseConfig, cooldown: 0, dailyLimit: 2 }
    const limit = await prepare(limitDir, limitConfig)
    const limitDraw = limit.commands.get('抽老婆').handler
    await limitDraw({ session: session() })
    await limitDraw({ session: session() })
    const limitBlocked = textOf(await limitDraw({ session: session() }))
    assert.match(limitBlocked, /今天的 2 次抽取机会已用完/)

    // 管理员独立 CD / 次数：管理员宽松、普通用户严格，互不影响。
    const adminDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-adminlimit-'))
    const adminConfig = {
      ...baseConfig,
      cooldown: 3600,
      dailyLimit: 1,
      adminCooldown: 0,
      adminDailyLimit: 100,
    }
    const adminCtx = await prepare(adminDir, adminConfig)
    const adminDraw = adminCtx.commands.get('抽老婆').handler
    const adminSession = session('10001', 'onebot', 1) // admins 列表里的管理员
    for (let index = 0; index < 3; index += 1) {
      assert.match(textOf(await adminDraw({ session: adminSession })), /抽到了：/, '管理员应使用独立限制，可连续抽 3 次')
    }
    const normalSession = session('99999', 'onebot', 1) // 普通用户
    await adminDraw({ session: normalSession })
    const normalCd = textOf(await adminDraw({ session: normalSession }))
    assert.match(normalCd, /冷却中，还需等待 \d+ 秒/, '普通用户应仍受全局 CD 限制')
    // 权限 4+ 的用户同样按管理员限制处理。
    const authorityAdmin = session('88888', 'onebot', 4)
    await adminDraw({ session: authorityAdmin })
    assert.match(textOf(await adminDraw({ session: authorityAdmin })), /抽到了：/, '权限 4+ 用户应使用管理员限制')

    // 管理员字段留空时回退到普通用户配置。
    const fallbackDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-adminfallback-'))
    const fallback = await prepare(fallbackDir, { ...baseConfig, cooldown: 3600, dailyLimit: 0 })
    const fallbackDraw = fallback.commands.get('抽老婆').handler
    await fallbackDraw({ session: adminSession })
    assert.match(
      textOf(await fallbackDraw({ session: adminSession })),
      /冷却中，还需等待 \d+ 秒/,
      '管理员配置留空时应回退到普通用户 CD',
    )

    // 照片缺失时仍显示文字并给出提示。
    const missingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-missing-'))
    const missingConfig = {
      ...baseConfig,
      waifus: [{ name: '小透明', photo: '不存在.jpg' }],
      cooldown: 0,
      dailyLimit: 0,
    }
    const missing = await prepare(missingDir, missingConfig)
    const missingResult = textOf(await missing.commands.get('抽老婆').handler({ session: session() }))
    assert.match(missingResult, /抽到了：小透明/)
    assert.match(missingResult, /照片发送失败：不存在\.jpg/)

    // 管理员命令：按文件名添加、权限校验、重复名字、附带图片自动保存、持久化。
    const manageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-manage-'))
    const manage = await prepare(manageDir)
    const manageList = manage.commands.get('老婆名单').handler
    const add = manage.commands.get('老婆添加').handler
    const remove = manage.commands.get('老婆删除').handler
    const photoDir = path.join(manageDir, 'data', 'waifu-draw', 'photos')

    assert.match(textOf(await add({ session: session(), options: {} }, '小丽', '小丽.jpg')), /已添加老婆“小丽”，照片：小丽\.jpg/)
    await fs.writeFile(path.join(photoDir, '小丽.jpg'), Buffer.from('fake-jpeg'))
    assert.match(textOf(manageList({ session: session() })), /当前老婆名单（共 3 位）/)
    assert.match(textOf(await add({ session: session('99999', 'onebot', 1), options: {} }, '无权', 'x.jpg')), /只有插件面板中设置的管理员/)
    assert.match(textOf(await add({ session: session(), options: {} }, '小丽', 'x.jpg')), /已经在名单中/)

    const imageSession = session()
    const base64 = Buffer.from('fake-png-bytes').toString('base64')
    imageSession.elements = [{ type: 'image', attrs: { url: `data:image/png;base64,${base64}` } }]
    assert.match(
      textOf(await add({ session: imageSession, options: {} }, '小云')),
      /已添加老婆“小云”，照片：小云\.png/,
    )
    assert.ok(await exists(path.join(photoDir, '小云.png')), '附带的图片应自动保存到照片目录')

    await Promise.all(manage.dispose.map((handler) => handler()))
    const manageReloaded = await prepare(manageDir)
    const reloadedList = manageReloaded.commands.get('老婆名单').handler
    assert.match(textOf(reloadedList({ session: session() })), /小云\.png/, '命令添加的名单应跨重启保留')

    assert.match(
      textOf(await manageReloaded.commands.get('老婆删除').handler({ session: session(), options: { keep: true } }, '小云')),
      /已保留照片文件/,
    )
    assert.ok(await exists(path.join(photoDir, '小云.png')), '-k 应保留照片文件')
    assert.match(
      textOf(await manageReloaded.commands.get('老婆删除').handler({ session: session(), options: {} }, '小丽')),
      /已删除对应照片文件/,
    )
    assert.ok(!(await exists(path.join(photoDir, '小丽.jpg'))), '默认删除应移除照片文件')
    assert.match(textOf(reloadedList({ session: session() })), /当前老婆名单（共 2 位）/)

    const overridden = await prepare(manageDir, {
      ...baseConfig,
      waifus: [{ name: '面板老婆', photo: '小红.jpg' }],
    })
    assert.match(
      textOf(overridden.commands.get('老婆名单').handler({ session: session() })),
      /当前老婆名单（共 1 位）：\n1\. 面板老婆/,
      '面板名单变化后应覆盖命令维护的名单',
    )

    // 成员资料模糊查询：本地照片优先、在线链接回退、权限、条数上限、动态导入。
    const queryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-query-'))
    await fs.mkdir(path.join(queryDir, 'data', 'waifu-draw', 'photos'), { recursive: true })
    await fs.writeFile(path.join(queryDir, 'data', 'waifu-draw', 'photos', '夏夜拯救世界-Moshi.png'), Buffer.from('fake-photo'))
    const memberData = {
      source: '腾讯文档「成员信息」工作表',
      sourceUrl: 'https://docs.qq.com/sheet/DZkpYRmFvTUZXT3ZI',
      members: [
        { name: 'Moshi', group: '夏夜拯救世界', weibo: 'https://weibo.com/u/1', photoFile: '夏夜拯救世界-Moshi.png', remark: '飞行成员', status: '' },
        { name: '未歌mika', group: '夏夜拯救世界', weibo: '', photoUrl: 'https://example.com/mika.jpg', remark: '原：Seeklink', status: '' },
        ...Array.from({ length: 12 }, (_, i) => ({ name: `Moshi替补${i}`, group: '测试团', remark: '', photoUrl: '' })),
      ],
    }
    await fs.writeFile(path.join(queryDir, 'data', 'waifu-draw', 'members.json'), JSON.stringify(memberData))
    const queryCtx = await prepare(queryDir)
    const query = queryCtx.commands.get('查老婆').handler
    const imported = queryCtx.commands.get('查老婆导入').handler

    const queryText = textOf(await query({ session: session('10001', 'onebot', 1) }, 'Moshi'))
    assert.match(queryText, /【Moshi】/)
    assert.match(queryText, /所属团体：夏夜拯救世界/)
    assert.match(queryText, /微博：https:\/\/weibo\.com\/u\/1/)
    assert.match(queryText, /备注：飞行成员/)
    assert.match(queryText, /docs\.qq\.com/)
    const queryElements = await query({ session: session('10001', 'onebot', 1) }, 'Moshi')
    assert.ok(queryElements.some((e) => e.type === 'image'), '本地照片应作为图片元素发送')
    assert.match(textOf(await query({ session: session('10001', 'onebot', 1) }, '不存在的人')), /没有找到/)
    assert.match(textOf(await query({ session: session('99999', 'onebot', 1) }, 'Moshi')), /只有插件面板/)
    assert.match(textOf(await query({ session: session('10001', 'onebot', 1) }, 'Moshi')), /还有 3 位匹配成员/)

    const importJson = JSON.stringify({
      members: [{ name: '新成员', group: '新团体', weibo: 'https://weibo.com/u/999', remark: '导入测试', photoUrl: '' }],
    })
    assert.match(
      textOf(await imported({ session: session('10001', 'onebot', 1) }, importJson)),
      /已导入成员资料 1 条/,
    )
    assert.match(
      textOf(await query({ session: session('10001', 'onebot', 1) }, '新成员')),
      /【新成员】[\s\S]*备注：导入测试/,
    )

    // 逐条发送：命中多张照片时文字与图片分开成独立消息，避免拼成一条被 QQ 拒收；
    // 超大本地图（>2 MB）回退在线链接。用独立上下文，避免前面的导入改写 members。
    const sendDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-send-'))
    await fs.mkdir(path.join(sendDir, 'data', 'waifu-draw', 'photos'), { recursive: true })
    await fs.writeFile(path.join(sendDir, 'data', 'waifu-draw', 'photos', '团-A.png'), Buffer.alloc(3 * 1024 * 1024))
    await fs.writeFile(path.join(sendDir, 'data', 'waifu-draw', 'members.json'), JSON.stringify({
      members: [
        { name: 'KIKO', group: '团', photoFile: '团-A.png', photoUrl: 'https://example.com/a.png' },
        { name: 'KIKO2', group: '团', photoUrl: 'https://example.com/b.png' },
      ],
    }))
    const sendCtx = await prepare(sendDir)
    const sentSession = session('10001', 'onebot', 1).enableSend()
    await sendCtx.commands.get('查老婆').handler({ session: sentSession }, 'kiko')
    assert.ok(sentSession.sent.length >= 5, '应逐条发送多条消息')
    const sentTexts = sentSession.sent.filter((m) => typeof m === 'string')
    assert.ok(sentTexts.some((m) => m.includes('【KIKO】')), '文字应单独成条')
    assert.ok(sentTexts.every((m) => !m.includes('"type":')), '文字与图片不应合并')
    const sentImages = sentSession.sent.filter((m) => m && m.type === 'image')
    assert.equal(sentImages.length, 2, '两位成员各发一张图片')
    assert.ok(
      sentImages.some((m) => String(m.attrs.url).startsWith('https://example.com/a.png')),
      '超大本地图应回退为在线链接图片',
    )
    assert.ok(sentTexts.some((m) => m.includes('资料来源：')), '末尾仍应发送来源声明')

    // 成员资料同步：本地照片优先、在线下载、下载失败回退、重名消歧、权限、名单覆盖。
    const syncDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-sync-'))
    await fs.mkdir(path.join(syncDir, 'data', 'waifu-draw', 'photos'), { recursive: true })
    await fs.writeFile(path.join(syncDir, 'data', 'waifu-draw', 'photos', '夏夜拯救世界-Moshi.png'), Buffer.from('fake-local'))
    const syncMembers = {
      source: '腾讯文档「成员信息」工作表',
      sourceUrl: 'https://docs.qq.com/sheet/DZkpYRmFvTUZXT3ZI',
      members: [
        { name: 'Moshi', group: '夏夜拯救世界', photoFile: '夏夜拯救世界-Moshi.png', photoUrl: 'https://example.com/moshi.png' },
        { name: 'Mika', group: '夏夜拯救世界', photoUrl: 'https://example.com/mika.png' },
        { name: 'Failed', group: '测试团', photoUrl: 'https://example.com/fail.png' },
        { name: 'NoPhoto', group: '测试团' },
        { name: 'Mika', group: '另一团', photoUrl: 'https://example.com/mika2.png' },
      ],
    }
    await fs.writeFile(path.join(syncDir, 'data', 'waifu-draw', 'members.json'), JSON.stringify(syncMembers))
    const syncCtx = await prepare(syncDir)
    const sync = syncCtx.commands.get('老婆同步').handler
    const originalFetch = global.fetch
    const fetchedUrls = []
    global.fetch = async (url) => {
      const target = String(url)
      fetchedUrls.push(target)
      if (target.includes('fail')) return { ok: false, status: 500 }
      return {
        ok: true,
        status: 200,
        headers: { get: (key) => (key.toLowerCase() === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => Buffer.from('fake-downloaded-png'),
      }
    }
    try {
      assert.match(textOf(await sync({ session: session('99999', 'onebot', 1) })), /只有插件面板/)
      const syncText = textOf(await sync({ session: session('10001', 'onebot', 1) }))
      assert.match(syncText, /共 5 位/)
      assert.match(syncText, /本地已有 1 张/)
      assert.match(syncText, /新下载 2 张/)
      assert.match(syncText, /下载失败 1 张/)
      assert.match(syncText, /无照片 1 位/)
      assert.deepEqual(fetchedUrls.sort(), [
        'https://example.com/fail.png',
        'https://example.com/mika.png',
        'https://example.com/mika2.png',
      ])

      const syncPhotoDir = path.join(syncDir, 'data', 'waifu-draw', 'photos')
      assert.equal((await fs.readFile(path.join(syncPhotoDir, '夏夜拯救世界-Moshi.png'))).toString(), 'fake-local')
      assert.equal((await fs.readFile(path.join(syncPhotoDir, '夏夜拯救世界-Mika.png'))).toString(), 'fake-downloaded-png')

      const savedWives = JSON.parse(await fs.readFile(path.join(syncDir, 'data', 'waifu-draw', 'wives.json'), 'utf8'))
      assert.equal(savedWives.wives.length, 5)
      assert.ok(savedWives.wives.some((wife) => wife.name === 'Mika（另一团）'))
      assert.ok(savedWives.wives.some((wife) => wife.name === 'Failed' && wife.photo === 'https://example.com/fail.png'))
      assert.ok(savedWives.wives.some((wife) => wife.name === 'NoPhoto' && wife.photo === ''))

      // 带来源参数时先导入再同步。
      const inlineSource = JSON.stringify({
        members: [{ name: '临时成员', group: '临时团', photoUrl: '' }],
      })
      const importSyncText = textOf(await sync({ session: session('10001', 'onebot', 1) }, inlineSource))
      assert.match(importSyncText, /共 1 位/)
    } finally {
      global.fetch = originalFetch
    }

    // 图片卡片模式：老婆统计返回 PNG 图片元素；查老婆每位成员一张卡片图，信息/链接/来源都在图上。
    const cardDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-card-'))
    await fs.mkdir(path.join(cardDir, 'data', 'waifu-draw', 'photos'), { recursive: true })
    // 用绘图库生成一张真实 PNG 作为公式照，验证卡片内嵌图片的完整链路。
    const { createCanvas } = require('@napi-rs/canvas')
    const photoCanvas = createCanvas(60, 90)
    const photoCtx = photoCanvas.getContext('2d')
    photoCtx.fillStyle = '#c33'
    photoCtx.fillRect(0, 0, 60, 90)
    await fs.writeFile(path.join(cardDir, 'data', 'waifu-draw', 'photos', '夏夜拯救世界-Moshi.png'), photoCanvas.toBuffer('image/png'))
    await fs.writeFile(path.join(cardDir, 'data', 'waifu-draw', 'members.json'), JSON.stringify({
      source: '腾讯文档「成员信息」工作表',
      sourceUrl: 'https://docs.qq.com/sheet/DZkpYRmFvTUZXT3ZI',
      members: [
        { name: 'Moshi', group: '夏夜拯救世界', weibo: 'https://weibo.com/u/5966871410', remark: '飞行成员', photoFile: '夏夜拯救世界-Moshi.png', status: '' },
        { name: 'KIKO', group: 'starecho', weibo: 'https://weibo.com/u/5687386169', remark: '原：LovePower', photoFile: '', status: '' },
      ],
    }))
    const cardCtx = await prepare(cardDir, { ...baseConfig, cardImage: true })
    const cardStats = await cardCtx.commands.get('老婆统计').handler({ session: session('10001', 'onebot', 1) })
    assert.equal(cardStats.type, 'image', '老婆统计应返回图片元素')
    assert.equal(cardStats.attrs.mime, 'image/png')
    assert.ok(cardStats.attrs.url.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), '应为 PNG 图片')
    const cardResults = await cardCtx.commands.get('查老婆').handler({ session: session('10001', 'onebot', 1) }, 'Moshi')
    assert.ok(cardResults.length >= 1 && cardResults.every((e) => e.type === 'image'), '查老婆应返回卡片图元素')
    assert.ok(cardResults[0].attrs.url.length > 1000, '卡片图应为真实 PNG 数据')

    // 成员资料更新：根据腾讯文档导出数据全量替换成员/团体/公式照/备注，照片按名字继承。
    const updateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-update-'))
    await fs.mkdir(path.join(updateDir, 'data', 'waifu-draw', 'photos'), { recursive: true })
    await fs.writeFile(path.join(updateDir, 'data', 'waifu-draw', 'members.json'), JSON.stringify({
      source: '腾讯文档「成员信息」工作表',
      sourceUrl: 'https://docs.qq.com/sheet/DZkpYRmFvTUZXT3ZI',
      members: [
        { name: 'Moshi', group: '旧团体', weibo: 'https://weibo.com/u/1', photoUrl: 'https://old/moshi.png', photoFile: '夏夜拯救世界-Moshi.png', remark: '旧备注', status: '' },
        { name: '将被移除', group: '旧团体', weibo: '', photoUrl: '', photoFile: '', remark: '', status: '' },
      ],
    }))
    const updateCtx = await prepare(updateDir)
    const update = updateCtx.commands.get('成员资料更新').handler
    const updateFile = path.join(updateDir, 'export.json')
    assert.match(textOf(await update({ session: session('99999', 'onebot', 1) }, '{}')), /只有插件面板/, '非管理员不能更新')

    // 1) members.json 格式：全量替换，旧库不存在的成员被移除；新数据缺照片时按名字继承。
    await fs.writeFile(updateFile, JSON.stringify({
      source: '腾讯文档「成员信息」工作表',
      sourceUrl: 'https://docs.qq.com/sheet/DZkpYRmFvTUZXT3ZI',
      members: [
        { name: 'Moshi', group: '夏夜拯救世界', remark: '飞行成员' },
        { name: '新成员', group: 'starecho', remark: '' },
      ],
    }))
    const jsonResult = textOf(await update({ session: session('10001', 'onebot', 1) }, updateFile))
    assert.match(jsonResult, /成员 2 位，团体 2 个/)
    assert.match(jsonResult, /有公式照 1 位，有备注 1 位/)
    const afterJson = JSON.parse(await fs.readFile(path.join(updateDir, 'data', 'waifu-draw', 'members.json'), 'utf8'))
    assert.equal(afterJson.members.length, 2, '应全量替换为 2 位')
    assert.equal(afterJson.members.some((m) => m.name === '将被移除'), false, '旧成员应被移除')
    const moshi = afterJson.members.find((m) => m.name === 'Moshi')
    assert.equal(moshi.group, '夏夜拯救世界', '团体应更新')
    assert.equal(moshi.remark, '飞行成员', '备注应更新')
    assert.equal(moshi.photoUrl, 'https://old/moshi.png', '公式照应按名字继承')
    assert.equal(moshi.photoFile, '夏夜拯救世界-Moshi.png', '本地照片应按名字继承')

    // 2) CSV 中文表头：团体向下填充、公式照列为空、备注中的逗号可解析。
    const csvFile = path.join(updateDir, 'export.csv')
    await fs.writeFile(csvFile, [
      ',灰色已退，蓝色暂休,,,,,,',
      '团体名称,成员信息,成员微博,最新公式照,应援色,个人群,备注,',
      '夏夜拯救世界,Moshi,https://weibo.com/u/5966871410, ,靛青色,,原：Seeklink，飞行成员,',
      ',猫鼬nekouyo,https://weibo.com/u/8484262123, ,云絮白,,飞行,',
    ].join('\n'))
    const csvResult = textOf(await update({ session: session('10001', 'onebot', 1) }, csvFile))
    assert.match(csvResult, /成员 2 位，团体 1 个/)
    const afterCsv = JSON.parse(await fs.readFile(path.join(updateDir, 'data', 'waifu-draw', 'members.json'), 'utf8'))
    const nekouyo = afterCsv.members.find((m) => m.name === '猫鼬nekouyo')
    assert.equal(nekouyo.group, '夏夜拯救世界', '团体列应向下填充')
    assert.equal(nekouyo.weibo, 'https://weibo.com/u/8484262123', '微博应解析')
    assert.equal(afterCsv.members.find((m) => m.name === 'Moshi').photoUrl, 'https://old/moshi.png', 'CSV 无公式照时继承旧库')

    // 3) API cells 格式：按行列提取，状态色判断已退/暂休。
    const cellsFile = path.join(updateDir, 'cells.json')
    await fs.writeFile(cellsFile, JSON.stringify({
      cells: [
        { row: 2, col: 1, string_value: 'Moshi' },
        { row: 2, col: 3, image_url: 'https://new/moshi.png' },
        { row: 3, col: 0, string_value: 'starecho' },
        { row: 3, col: 1, string_value: 'kiko', font_color: 'FFBFBFBF' },
      ],
      styles: [{ row: 3, col: 1, font_color: 'FFBFBFBF' }],
    }))
    const cellsResult = textOf(await update({ session: session('10001', 'onebot', 1) }, cellsFile))
    assert.match(cellsResult, /成员 2 位，团体 2 个/)
    const afterCells = JSON.parse(await fs.readFile(path.join(updateDir, 'data', 'waifu-draw', 'members.json'), 'utf8'))
    const kiko = afterCells.members.find((m) => m.name === 'kiko')
    assert.equal(kiko.status, '（已退）', '灰色字体应标记为已退')
    assert.equal(kiko.group, 'starecho', '团体应解析')

    // 空名单不应崩溃。
    const empty = createContext(await fs.mkdtemp(path.join(os.tmpdir(), 'waifu-draw-empty-')))
    await plugin.apply(empty.context, { ...baseConfig, waifus: [] })
    assert.match(textOf(await empty.commands.get('抽老婆').handler({ session: session() })), /还没有添加老婆/)
    assert.match(textOf(await empty.commands.get('老婆统计').handler({ session: session() })), /已有占比：0\.00%/)

    // 先让仍有延迟落盘定时器的上下文完成写入，再删临时目录（避免 Windows 上 rmdir 竞态）。
    for (const handle of [cd, limit, adminCtx, fallback, missing, first, cross, queryCtx, sendCtx, syncCtx, cardCtx, updateCtx]) {
      await Promise.all(handle.dispose.map((handler) => handler()))
    }
    for (const dir of [cdDir, limitDir, adminDir, fallbackDir, missingDir, manageDir, firstDir, crossDir, queryDir, sendDir, syncDir, cardDir, updateDir]) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
    console.log('smoke tests passed: draw / stats / admin / persistence / cooldown / daily limit / admin separate limits / missing photo / manage commands / panel override / member query / import / member update / member sync / image cards / empty list / first-draw hint / cross-group')
  } finally {
    await fs.rm(baseDir, { recursive: true, force: true })
  }
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
