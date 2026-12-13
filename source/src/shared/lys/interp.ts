import type { Expr, Program, Stmt } from './ast'
import { LysError, type Pos } from './errors'
import { isCallable, isMap, makeMap, markCallable, toHost, toLys, toText, truthy, typeName, type LysCallable, type LysMap, type LysValue } from './values'

/*
 * Lys 解释器。
 *
 * 设计目标：让扩展脚本能做「读曲库、改标题、发通知」这类事，但拿不到
 * Node/Electron 的任何能力。手段不是黑名单，而是白名单：
 * - 值只有 null/bool/number/string/array/plain-object/函数；
 * - 函数只有脚本函数和宿主包装函数；
 * - 所有宿主能力通过 `lyra.*` 显式注入；
 * - 解释器自带 fuel（步数）与递归深度上限，死循环不会拖死主进程。
 *
 * 这个文件是扩展系统的安全边界，改动前先看 values.ts 的宿主/脚本值转换。
 */

/** 宿主 API 的原始形状：纯数据 + 回调，脚本侧会被包成宿主函数 */
export interface HostBindings {
  [key: string]: ((...args: unknown[]) => unknown) | HostBindings
}

export interface InterpreterOptions {
  /** 单次执行允许的最大步数：一条无限循环会被它掐断，而不是让主进程卡死 */
  fuel?: number
  /** 递归深度上限 */
  maxDepth?: number
}

type Flow =
  | { type: 'normal' }
  | { type: 'break' }
  | { type: 'continue' }
  | { type: 'return'; value: LysValue }

/**
 * 词法作用域链。每个块/函数创建一个 Env，查找沿 parent 向上。
 * 没有 `var` 提升：`let` 只在当前 Env 定义，函数体/循环体各自一层。
 */
class Env {
  private vars = new Map<string, LysValue>()

  constructor(private readonly parent: Env | null) {}

  /** 在当前层定义/覆盖；同名内层会遮蔽外层，而不是改外层。 */
  define(name: string, value: LysValue): void {
    this.vars.set(name, value)
  }

  /** 是否存在（含祖先层）；`get` 前必须先问，否则可能拿到 undefined。 */
  has(name: string): boolean {
    return this.vars.has(name) || Boolean(this.parent?.has(name))
  }

  /** 只在 `has` 为真时调用；找不到时返回 undefined 是内部兜底，不应外泄。 */
  get(name: string): LysValue {
    if (this.vars.has(name)) return this.vars.get(name) as LysValue
    if (this.parent) return this.parent.get(name)
    return undefined as unknown as LysValue
  }

  /** 赋值只改已声明的变量；返回 false 表示整条链上都没声明，由调用方报错。 */
  assign(name: string, value: LysValue): boolean {
    if (this.vars.has(name)) {
      this.vars.set(name, value)
      return true
    }
    return this.parent?.assign(name, value) ?? false
  }
}

/** 脚本里 `fn` 定义的函数：闭包指向定义处的 Env，调用时新建一层局部 Env。 */
interface ScriptFunction extends LysCallable {
  kind: 'script'
  params: string[]
  body: Stmt[]
  closure: Env
}

/** 宿主或内建函数：只暴露一个同步 call，参数/返回值都已转成 Lys 值。 */
interface NativeFunction extends LysCallable {
  kind: 'native'
  call: (args: LysValue[], pos: Pos) => LysValue
}

// 这些上限是「防呆」而不是「防恶意」：真正恶意脚本应通过进程/权限隔离处理。
// 3M 步足够普通脚本跑完；100 层递归覆盖常见树遍历；10 万元素限制内存放大。
const DEFAULT_FUEL = 3_000_000
const DEFAULT_DEPTH = 100
const MAX_COLLECTION = 100_000
// 运行时兜底：即使解析器放过，动态下标也不能碰原型链相关键。
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/** 所有属性读写前的最后一道键名检查；点号属性在解析期已查过一次。 */
function ensurePlainKey(key: string, pos: Pos): string {
  if (FORBIDDEN_KEYS.has(key)) throw new LysError(`不允许访问关键字 ${key}`, pos)
  return key
}

function isScriptFunction(value: LysValue): value is ScriptFunction {
  return isCallable(value) && value.kind === 'script'
}

/**
 * `==`/`!=` 的结构比较。只比较纯数据：
 * - 列表按顺序逐项递归；
 * - 映射按键集合 + 对应值递归；
 * - 其余（函数、null、布尔、数字、字符串）用 `===` 直接比较。
 * `depth` 上限防止自引用结构把比较拖进无限递归；超过上限按不相等处理。
 */
function deepEqual(a: LysValue, b: LysValue, depth = 0): boolean {
  if (a === b) return true
  if (depth > 20) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((item, index) => deepEqual(item, b[index], depth + 1))
  }
  if (isMap(a) && isMap(b)) {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    if (aKeys.length !== bKeys.length) return false
    return aKeys.every((key) => key in b && deepEqual(a[key], b[key], depth + 1))
  }
  return false
}

/**
 * 解释器。它只认识上面那套值，不碰任何 JS 能力：
 * 没有 eval、没有属性反射、没有原型链；所有副作用都必须经过宿主 API。
 */
export class Interpreter {
  private readonly globals = new Env(null)
  private readonly nativeFuel: number
  private readonly maxDepth: number
  private fuel: number
  private depth = 0

  constructor(hosts: HostBindings, options: InterpreterOptions = {}) {
    this.nativeFuel = options.fuel ?? DEFAULT_FUEL
    this.maxDepth = options.maxDepth ?? DEFAULT_DEPTH
    this.fuel = this.nativeFuel
    // 宿主 API 统一挂在全局 `lyra` 下；脚本没有别的入口能触达宿主。
    this.globals.define('lyra', this.wrapHost(hosts, 'lyra'))
    this.installBuiltins()
  }

  /**
   * 递归把宿主对象转成 LysMap。
   * 函数会被包成 NativeFunction：参数先 `toHost` 交给 JS，返回值再 `toLys` 收回。
   * 非函数、非对象的值不应该出现在 HostBindings 里，这里不做兜底。
   */
  private wrapHost(bindings: HostBindings, path: string): LysMap {
    const map = makeMap()
    for (const [key, value] of Object.entries(bindings)) {
      if (typeof value === 'function') {
        const fn = markCallable<NativeFunction>({
          kind: 'native',
          name: `${path}.${key}`,
          call: (args) => toLys(value(...args.map((arg) => toHost(arg))))
        })
        map[key] = fn
      } else {
        map[key] = this.wrapHost(value, `${path}.${key}`)
      }
    }
    return map
  }

  /** 内建函数统一用这个工厂，保证 `kind`/`name` 标记一致，便于报错时显示来源。 */
  private native(name: string, call: (args: LysValue[], pos: Pos) => LysValue): NativeFunction {
    return markCallable({ kind: 'native', name, call })
  }

  /**
   * 内建函数表：刻意保持小而正交，全部同步、全部有类型检查。
   * 分类：集合/字符串/数字/类型；没有正则、没有文件、没有网络——
   * 这些如果需要，应由宿主以 `lyra.*` 显式提供并做权限判断。
   */
  private installBuiltins(): void {
    const define = (name: string, call: (args: LysValue[], pos: Pos) => LysValue): void => {
      this.globals.define(name, this.native(name, call))
    }

    // --- 集合与长度 -------------------------------------------------------
    define('len', (args, pos) => {
      const value = args[0]
      if (typeof value === 'string' || Array.isArray(value)) return value.length
      if (isMap(value)) return Object.keys(value).length
      throw new LysError(`len() 不接受${typeName(value ?? null)}`, pos)
    })

    // --- 类型转换 ---------------------------------------------------------
    define('str', (args) => toText(args[0] ?? null))

    define('num', (args, pos) => {
      const value = args[0]
      if (typeof value === 'number') return value
      if (typeof value === 'boolean') return value ? 1 : 0
      if (typeof value === 'string') {
        const parsed = Number(value.trim())
        if (!Number.isFinite(parsed)) throw new LysError(`「${value}」不是数字`, pos)
        return parsed
      }
      throw new LysError(`num() 不接受${typeName(value ?? null)}`, pos)
    })

    // --- 数字序列 ---------------------------------------------------------
    define('range', (args, pos) => {
      const from = args[0] ?? 0
      const to = args[1] ?? 0
      const step = args[2] ?? 1
      if (typeof from !== 'number' || typeof to !== 'number' || typeof step !== 'number') {
        throw new LysError('range(起点, 终点, 步长) 只接受数字', pos)
      }
      if (step === 0) throw new LysError('range() 的步长不能是 0', pos)
      const out: LysValue[] = []
      for (let value = from; step > 0 ? value < to : value > to; value += step) {
        out.push(value)
        if (out.length > MAX_COLLECTION) throw new LysError('range() 生成的列表太长', pos)
      }
      return out
    })

    // --- 映射/列表查询 -----------------------------------------------------
    define('keys', (args, pos) => {
      const value = args[0]
      if (!isMap(value)) throw new LysError('keys() 只接受映射', pos)
      return Object.keys(value)
    })

    define('has', (args, pos) => {
      const [value, key] = args
      if (isMap(value)) return typeof key === 'string' && key in value
      if (Array.isArray(value)) return typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < value.length
      throw new LysError('has() 只接受列表或映射', pos)
    })

    define('push', (args, pos) => {
      const [list, value] = args
      if (!Array.isArray(list)) throw new LysError('push() 的第一个参数要写成列表', pos)
      if (list.length >= MAX_COLLECTION) throw new LysError('列表太长，push 被拒绝', pos)
      list.push(value ?? null)
      return list
    })

    // --- 列表/字符串变换 ---------------------------------------------------
    define('join', (args, pos) => {
      const [list, sep] = args
      if (!Array.isArray(list)) throw new LysError('join() 的第一个参数要写成列表', pos)
      return list.map((item) => toText(item)).join(typeof sep === 'string' ? sep : ',')
    })

    define('split', (args, pos) => {
      const [text, sep] = args
      if (typeof text !== 'string' || typeof sep !== 'string' || !sep) {
        throw new LysError('split(文本, 分隔符) 需要两个非空字符串', pos)
      }
      return text.split(sep)
    })

    define('trim', (args, pos) => {
      if (typeof args[0] !== 'string') throw new LysError('trim() 只接受字符串', pos)
      return args[0].trim()
    })

    define('upper', (args, pos) => {
      if (typeof args[0] !== 'string') throw new LysError('upper() 只接受字符串', pos)
      return args[0].toUpperCase()
    })

    define('lower', (args, pos) => {
      if (typeof args[0] !== 'string') throw new LysError('lower() 只接受字符串', pos)
      return args[0].toLowerCase()
    })

    // --- 类型与数学 -------------------------------------------------------
    define('type', (args) => typeName(args[0] ?? null))

    define('abs', (args, pos) => {
      if (typeof args[0] !== 'number') throw new LysError('abs() 只接受数字', pos)
      return Math.abs(args[0])
    })

    define('floor', (args, pos) => {
      if (typeof args[0] !== 'number') throw new LysError('floor() 只接受数字', pos)
      return Math.floor(args[0])
    })

    define('ceil', (args, pos) => {
      if (typeof args[0] !== 'number') throw new LysError('ceil() 只接受数字', pos)
      return Math.ceil(args[0])
    })

    define('round', (args, pos) => {
      if (typeof args[0] !== 'number') throw new LysError('round() 只接受数字', pos)
      return Math.round(args[0])
    })

    define('min', (args, pos) => {
      const [a, b] = args
      if (typeof a !== 'number' || typeof b !== 'number') throw new LysError('min() 只接受数字', pos)
      return Math.min(a, b)
    })

    define('max', (args, pos) => {
      const [a, b] = args
      if (typeof a !== 'number' || typeof b !== 'number') throw new LysError('max() 只接受数字', pos)
      return Math.max(a, b)
    })
  }

  /**
   * 扣一步预算。语句、表达式、循环每轮、原生调用都会扣；
   * 预算耗尽直接抛错，这是解释器唯一的「抢占」机制，依赖所有执行路径都调用它。
   */
  private tick(pos: Pos, cost = 1): void {
    this.fuel -= cost
    if (this.fuel < 0) {
      throw new LysError('脚本执行超过步数上限（多半是死循环，或者循环体太重）', pos)
    }
  }

  /** 跑一遍顶层代码；重复调用会沿用同一份全局变量（扩展热重载依赖这一点）。 */
  run(program: Program): void {
    this.fuel = this.nativeFuel
    const flow = this.execBlock(program.body, this.globals)
    if (flow.type === 'return') {
      // 顶层 return 只是提前结束，不算错误
      return
    }
  }

  /**
   * 宿主主动调用脚本里的函数（命令、定时器、歌词回调都走这里）。
   * 每次调用都重置 fuel 与 depth：长时间驻留的扩展不应因为历史累计步数而突然失效。
   */
  invoke(fn: LysValue, args: LysValue[] = []): LysValue {
    this.fuel = this.nativeFuel
    this.depth = 0
    if (!isCallable(fn)) throw new Error('要调用的不是一个函数')
    return this.callValue(fn, args, { line: 0, column: 0 })
  }

  lookup(name: string): LysValue {
    return this.globals.get(name)
  }

  /**
   * 顺序执行语句列表，遇到非 normal 流控立即返回。
   * break/continue/return 都通过 Flow 向上冒泡，由最近的循环或函数消费；
   * 如果一路冒到顶层，`run` 只把 return 视为正常结束。
   */
  private execBlock(body: Stmt[], env: Env): Flow {
    for (const statement of body) {
      const flow = this.exec(statement, env)
      if (flow.type !== 'normal') return flow
    }
    return { type: 'normal' }
  }

  /**
   * 单条语句执行。
   * 注意 `for` 的循环变量定义在当前 env 而不是子 env：循环结束后变量仍可见，
   * 这是有意的（脚本短小，少一层作用域更直观）；不要在循环里 `let` 同名变量。
   */
  private exec(statement: Stmt, env: Env): Flow {
    this.tick(statement.pos)
    switch (statement.kind) {
      case 'let': {
        env.define(statement.name, this.eval(statement.value, env))
        return { type: 'normal' }
      }
      case 'set': {
        this.assign(statement.target, this.eval(statement.value, env), env)
        return { type: 'normal' }
      }
      case 'fn': {
        // 函数值是闭包：捕获定义处的 Env，而不是调用处的。
        const fn = markCallable<ScriptFunction>({
          kind: 'script',
          name: statement.name,
          params: statement.params,
          body: statement.body,
          closure: env
        })
        env.define(statement.name, fn)
        return { type: 'normal' }
      }
      case 'if': {
        if (truthy(this.eval(statement.test, env))) return this.execBlock(statement.then, env)
        if (statement.otherwise) return this.execBlock(statement.otherwise, env)
        return { type: 'normal' }
      }
      case 'for': {
        const iterable = this.eval(statement.iterable, env)
        // 先快照：脚本可能在循环体里 push/修改原列表，快照保证迭代次数可预期，
        // 也避免边遍历边扩容导致的跳跃。字符串按码点展开，中文不会被拆成半个。
        const items = Array.isArray(iterable) ? [...iterable] : typeof iterable === 'string' ? [...iterable] : null
        if (!items) throw new LysError(`for 只能遍历列表或字符串，拿到的是${typeName(iterable)}`, statement.pos)
        for (const item of items) {
          this.tick(statement.pos)
          env.define(statement.name, item)
          const flow = this.execBlock(statement.body, env)
          if (flow.type === 'break') break
          if (flow.type === 'return') return flow
        }
        return { type: 'normal' }
      }
      case 'while': {
        // 每轮都重新求值条件；每轮扣 fuel，死循环会在预算耗尽时报错。
        while (truthy(this.eval(statement.test, env))) {
          this.tick(statement.pos)
          const flow = this.execBlock(statement.body, env)
          if (flow.type === 'break') break
          if (flow.type === 'return') return flow
        }
        return { type: 'normal' }
      }
      case 'break':
        return { type: 'break' }
      case 'continue':
        return { type: 'continue' }
      case 'return':
        return { type: 'return', value: statement.value ? this.eval(statement.value, env) : null }
      case 'expr':
        this.eval(statement.value, env)
        return { type: 'normal' }
      default:
        return { type: 'normal' }
    }
  }

  /**
   * `set` 的赋值目标解析。
   * - 变量：必须已声明（没有隐式全局）；
   * - 属性：只允许普通映射，键名过保留表；
   * - 下标：列表要求整数且在界内，映射要求字符串键。
   * 列表越界赋值直接报错，不自动扩容——脚本里的越界几乎总是 bug。
   */
  private assign(target: Expr, value: LysValue, env: Env): void {
    if (target.kind === 'ident') {
      if (!env.assign(target.name, value)) {
        throw new LysError(`变量 ${target.name} 还没用 let 声明`, target.pos)
      }
      return
    }
    if (target.kind === 'member') {
      const object = this.eval(target.object, env)
      if (!isMap(object)) throw new LysError(`不能给${typeName(object)}设置属性`, target.pos)
      ensurePlainKey(target.name, target.pos)
      object[target.name] = value
      return
    }
    if (target.kind === 'index') {
      const object = this.eval(target.object, env)
      const key = this.eval(target.index, env)
      if (Array.isArray(object)) {
        if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key >= object.length) {
          throw new LysError('列表下标越界', target.pos)
        }
        object[key] = value
        return
      }
      if (isMap(object)) {
        if (typeof key !== 'string') throw new LysError('映射的键必须是字符串', target.pos)
        ensurePlainKey(key, target.pos)
        object[key] = value
        return
      }
      throw new LysError(`不能给${typeName(object)}按下标赋值`, target.pos)
    }
    throw new LysError('等号左边只能写变量、属性或下标', target.pos)
  }

  /**
   * 表达式求值。每个分支返回 LysValue；不存在「JS 对象泄漏」路径：
   * 列表是普通数组，映射是 `makeMap()`（无原型），函数是带标记的 callable 对象。
   */
  private eval(expr: Expr, env: Env): LysValue {
    this.tick(expr.pos)
    switch (expr.kind) {
      case 'number':
        return expr.value
      case 'string':
        return expr.value
      case 'boolean':
        return expr.value
      case 'null':
        return null
      case 'list':
        return expr.items.map((item) => this.eval(item, env))
      case 'map': {
        const map = makeMap()
        for (const entry of expr.entries) {
          ensurePlainKey(entry.key, expr.pos)
          map[entry.key] = this.eval(entry.value, env)
        }
        return map
      }
      case 'ident': {
        if (!env.has(expr.name)) throw new LysError(`未定义的变量 ${expr.name}`, expr.pos)
        return env.get(expr.name)
      }
      case 'member': {
        const object = this.eval(expr.object, env)
        if (isMap(object)) {
          ensurePlainKey(expr.name, expr.pos)
          // 自己存了 length 就以自己的为准；否则才返回键数量，别让脚本的字段被内置语义顶掉。
          // 访问不存在的键返回 null，而不是 undefined：undefined 不是 Lys 值。
          if (expr.name in object) return object[expr.name]
          if (expr.name === 'length') return Object.keys(object).length
          return null
        }
        if (expr.name === 'length') {
          if (Array.isArray(object)) return object.length
          if (typeof object === 'string') return object.length
        }
        throw new LysError(`${typeName(object)}上没有属性 ${expr.name}`, expr.pos)
      }
      case 'index': {
        const object = this.eval(expr.object, env)
        const key = this.eval(expr.index, env)
        // 列表：整数下标，越界报错（不返回 null，避免把「长度算错」藏起来）。
        if (Array.isArray(object)) {
          if (typeof key !== 'number' || !Number.isInteger(key)) {
            throw new LysError('列表下标必须是整数', expr.pos)
          }
          if (key < 0 || key >= object.length) {
            throw new LysError(`列表下标 ${key} 越界（长度 ${object.length}）`, expr.pos)
          }
          return object[key]
        }
        if (typeof object === 'string') {
          if (typeof key !== 'number' || !Number.isInteger(key)) throw new LysError('字符串下标必须是整数', expr.pos)
          if (key < 0 || key >= object.length) throw new LysError('字符串下标越界', expr.pos)
          return object[key]
        }
        if (isMap(object)) {
          if (typeof key !== 'string') throw new LysError('映射的键必须是字符串', expr.pos)
          ensurePlainKey(key, expr.pos)
          return key in object ? object[key] : null
        }
        throw new LysError(`${typeName(object)}不能按[]取值`, expr.pos)
      }
      case 'unary': {
        const value = this.eval(expr.operand, env)
        if (expr.op === '!') return !truthy(value)
        if (typeof value !== 'number') throw new LysError('负号只能用在数字上', expr.pos)
        return -value
      }
      case 'logical': {
        const left = this.eval(expr.left, env)
        // 短路返回「原值」而不是布尔：`a || b` 可当默认值用，`a && b` 可当条件取值用。
        if (expr.op === '&&') return truthy(left) ? this.eval(expr.right, env) : left
        return truthy(left) ? left : this.eval(expr.right, env)
      }
      case 'binary':
        return this.binary(expr.op, this.eval(expr.left, env), this.eval(expr.right, env), expr.pos)
      case 'call': {
        const callee = this.eval(expr.callee, env)
        const args = expr.args.map((arg) => this.eval(arg, env))
        return this.callValue(callee, args, expr.pos)
      }
    }
  }

  /**
   * 二元运算。策略是「窄语义」：
   * - `+` 只做 number+number 或含字符串的拼接，其他类型直接报错；
   * - 算术只接受数字，除零报错；
   * - 比较只允许同类型（数字/数字、字符串/字符串），避免 JS 隐式转换的坑。
   */
  private binary(op: string, left: LysValue, right: LysValue, pos: Pos): LysValue {
    switch (op) {
      case '+':
        if (typeof left === 'string' || typeof right === 'string') return toText(left) + toText(right)
        if (typeof left === 'number' && typeof right === 'number') return left + right
        throw new LysError(`不能把${typeName(left)}和${typeName(right)}相加`, pos)
      case '-':
      case '*':
      case '/':
      case '%': {
        if (typeof left !== 'number' || typeof right !== 'number') {
          throw new LysError(`「${op}」只能用在数字上`, pos)
        }
        if ((op === '/' || op === '%') && right === 0) throw new LysError('不能除以零', pos)
        if (op === '-') return left - right
        if (op === '*') return left * right
        if (op === '/') return left / right
        return left % right
      }
      case '==':
        return deepEqual(left, right)
      case '!=':
        return !deepEqual(left, right)
      case '<':
      case '<=':
      case '>':
      case '>=': {
        const comparable =
          (typeof left === 'number' && typeof right === 'number') ||
          (typeof left === 'string' && typeof right === 'string')
        if (!comparable) throw new LysError('大小比较只能用在两个数字或两个字符串之间', pos)
        if (op === '<') return left < right
        if (op === '<=') return left <= right
        if (op === '>') return left > right
        return left >= right
      }
      default:
        throw new LysError(`不支持的运算符 ${op}`, pos)
    }
  }

  /**
   * 调用分派。
   * - 原生函数：异常统一包成 LysError，绝不让宿主异常以原始形态冒到脚本层；
   * - 脚本函数：严格参数个数（不做可选参数/默认值），新建 Env 绑定形参，
   *   depth 计数在 finally 里回退，异常也不会污染后续调用的深度。
   */
  private callValue(callee: LysValue, args: LysValue[], pos: Pos): LysValue {
    if (!isCallable(callee)) throw new LysError(`${typeName(callee)}不能当函数调用`, pos)

    if (callee.kind === 'native') {
      this.tick(pos)
      try {
        return (callee as NativeFunction).call(args, pos)
      } catch (err) {
        if (err instanceof LysError) throw err
        throw new LysError((err as Error).message, pos)
      }
    }

    const fn = callee as ScriptFunction
    if (fn.params.length !== args.length) {
      throw new LysError(`函数 ${fn.name} 需要 ${fn.params.length} 个参数，实际给了 ${args.length} 个`, pos)
    }
    if (this.depth >= this.maxDepth) {
      throw new LysError(`递归太深（上限 ${this.maxDepth} 层）`, pos)
    }

    const local = new Env(fn.closure)
    fn.params.forEach((name, index) => local.define(name, args[index]))
    this.depth += 1
    try {
      const flow = this.execBlock(fn.body, local)
      return flow.type === 'return' ? flow.value : null
    } finally {
      this.depth -= 1
    }
  }
}

export { isScriptFunction }
