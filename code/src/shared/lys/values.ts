/**
 * Lys 的全部值类型。
 *
 * 注意这里没有 `undefined`、没有 Date/RegExp/Map/Set，也没有任意 class 实例：
 * 宿主数据在进入脚本前会被 `toLys` 深拷贝/裁剪，脚本拿不到 JS 内部对象。
 */
export type LysValue = number | string | boolean | null | LysValue[] | LysMap | LysCallable

/** 映射一律用 null 原型：脚本里读不到 any 的 constructor / __proto__，也就爬不进 JS 内部 */
export interface LysMap {
  [key: string]: LysValue
}

/** 函数值的最小契约；`kind` 决定解释器走原生调用还是脚本闭包调用。 */
export interface LysCallable {
  kind: 'native' | 'script'
  name: string
}

/** 私有品牌：仅用 kind/name 做鸭子判定的话，脚本写个 {kind:"native", name:"x"} 就能冒充函数 */
const CALLABLE_BRAND = Symbol('lyra.callable')

/**
 * 给函数对象打私有品牌。
 * Symbol 不可被脚本枚举/伪造，`isCallable` 只认这个品牌；
 * 脚本即便构造 `{kind:"native"}` 也无法冒充可调用值。
 */
export function markCallable<T extends LysCallable>(fn: T): T {
  Object.defineProperty(fn, CALLABLE_BRAND, { value: true })
  return fn
}

/** 创建空原型映射；所有脚本映射都必须从这里来，不能直接写 `{}`。 */
export function makeMap(entries: Record<string, LysValue> = {}): LysMap {
  const map = Object.create(null) as LysMap
  for (const [key, value] of Object.entries(entries)) map[key] = value
  return map
}

/** 映射 = 非空对象、非数组、非函数；函数也是对象，所以必须先排除 callable。 */
export function isMap(value: LysValue): value is LysMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isCallable(value)
}

export function isCallable(value: LysValue): value is LysCallable {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as unknown as Record<symbol, unknown>)[CALLABLE_BRAND] === true
  )
}

/** 面向脚本作者的中文类型名，报错信息直接用它。 */
export function typeName(value: LysValue): string {
  if (value === null) return '空值'
  if (Array.isArray(value)) return '列表'
  if (isCallable(value)) return '函数'
  if (isMap(value)) return '映射'
  if (typeof value === 'number') return '数字'
  if (typeof value === 'string') return '字符串'
  return '布尔'
}

/**
 * 展示用字符串：脚本里 str() 与字符串拼接都走它。
 * `seen` 记录当前递归路径上的容器，用于检测脚本自己 push 出来的环；
 * `depth` 限制嵌套层数，超深结构输出省略号而不是爆栈。
 */
export function toText(value: LysValue, depth = 0, seen = new Set<object>()): string {
  if (depth > 20) return '…'
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    // 脚本可以 push 自己形成环；直接递归会把主进程卡死
    if (seen.has(value)) return '[循环]'
    seen.add(value)
    const text = `[${value.map((item) => toText(item, depth + 1, seen)).join(', ')}]`
    seen.delete(value)
    return text
  }
  if (isCallable(value)) return `<函数 ${value.name}>`
  if (isMap(value)) {
    if (seen.has(value)) return '[循环]'
    seen.add(value)
    const parts = Object.keys(value).map((key) => `${key}: ${toText(value[key], depth + 1, seen)}`)
    seen.delete(value)
    return `{${parts.join(', ')}}`
  }
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return value
}

/**
 * 真值规则大体跟 JS 一致，但空列表/空映射为假（JS 里对象恒为真）。
 * 这样 `if (list)` 可以直接判断「有没有内容」，脚本更短。
 */
export function truthy(value: LysValue): boolean {
  if (value === null) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (isCallable(value)) return true
  return Object.keys(value as LysMap).length > 0
}

/**
 * 宿主 → 脚本的边界转换。
 * - 深拷贝数组/普通对象，脚本后续修改不会影响宿主状态；
 * - `undefined`/NaN/Infinity/函数/类实例统一变成 null（函数不直接暴露）；
 * - 只处理 own enumerable 属性，getter 会被执行一次，宿主 API 不应返回带副作用的 getter。
 */
export function toLys(input: unknown, depth = 0): LysValue {
  if (depth > 20) return null
  if (input === null || input === undefined) return null
  if (typeof input === 'number') return Number.isFinite(input) ? input : null
  if (typeof input === 'string' || typeof input === 'boolean') return input
  if (Array.isArray(input)) return input.map((item) => toLys(item, depth + 1))
  if (typeof input === 'object') {
    const map = Object.create(null) as LysMap
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      map[key] = toLys(value, depth + 1)
    }
    return map
  }
  return null
}

/**
 * 脚本 → 宿主的边界转换。
 * 与 `toLys` 不同，这里遇到循环引用会抛错：宿主拿到带环的对象后很难安全序列化。
 * 函数保持原引用（仍是标记过的 callable），宿主只能通过 `Interpreter.invoke` 调用，
 * 不能当普通 JS 函数直接执行。
 */
export function toHost(input: LysValue, depth = 0, seen = new Set<object>()): unknown {
  if (depth > 20) throw new Error('值嵌套太深，无法交给宿主')
  if (input === null) return null
  if (Array.isArray(input)) {
    if (seen.has(input)) throw new Error('值里存在循环引用，无法交给宿主')
    seen.add(input)
    const out = input.map((item) => toHost(item, depth + 1, seen))
    seen.delete(input)
    return out
  }
  if (isCallable(input)) return input
  if (isMap(input)) {
    if (seen.has(input)) throw new Error('值里存在循环引用，无法交给宿主')
    seen.add(input)
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(input)) out[key] = toHost(input[key], depth + 1, seen)
    seen.delete(input)
    return out
  }
  return input
}
