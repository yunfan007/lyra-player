import type { BinaryOp, Expr, Program, Stmt } from './ast'
import { LysError } from './errors'
import { tokenize, type Token } from './lexer'

/**
 * 在语法层就封死的属性名。
 *
 * 运行时对象是普通 JS 对象，如果允许脚本写 `obj.__proto__` / `obj.constructor`，
 * 就等于把原型链暴露给沙箱脚本。解析期直接报错，比运行时逐处检查更可靠。
 */
const RESERVED_MEMBERS = new Set(['__proto__', 'constructor', 'prototype', '__defineGetter__', '__defineSetter__'])

/**
 * 递归下降解析。语法是 JS 的子集，但有意砍掉了一批东西：
 * 没有函数表达式、没有箭头函数、没有类、没有解构、没有三元运算符。
 * 语句用分号结尾（可以省，但必须靠分号区分「两个表达式语句」），块用花括号。
 */
class Parser {
  // 当前 token 下标；`peek`/`next` 都围绕它移动。EOF 也占一个位置，
  // 因此 `peek` 用 min 兜底，越界时永远返回最后一个 EOF token。
  private index = 0

  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.index + offset, this.tokens.length - 1)]
  }

  /** 取当前 token 并前进；调用前应已确认类型。 */
  private next(): Token {
    const token = this.peek()
    this.index += 1
    return token
  }

  /** 当前 token 是否为指定关键字/标点。 */
  private at(value: string): boolean {
    const token = this.peek()
    return (token.type === 'punct' || token.type === 'keyword') && token.value === value
  }

  /** 匹配则消费并返回 true，不匹配不动游标。 */
  private eat(value: string): boolean {
    if (!this.at(value)) return false
    this.index += 1
    return true
  }

  /** 强制期望某个 token，否则带位置报错。 */
  private expect(value: string): Token {
    if (!this.at(value)) {
      const token = this.peek()
      throw new LysError(`这里应该是「${value}」，实际是「${token.value || '文件结尾'}」`, token.pos)
    }
    return this.next()
  }

  private expectIdent(what = '名字'): Token {
    const token = this.peek()
    if (token.type !== 'ident') throw new LysError(`${what}只能由字母、数字、下划线组成`, token.pos)
    this.index += 1
    return token
  }

  /** 顶层就是语句列表，直到 EOF；空程序合法（返回空 body）。 */
  parseProgram(): Program {
    const body: Stmt[] = []
    while (this.peek().type !== 'eof') body.push(this.parseStatement())
    return { body }
  }

  /** 解析 `{ ... }`。这里不建作用域，作用域由解释器按 block 处理。 */
  private parseBlock(): Stmt[] {
    this.expect('{')
    const body: Stmt[] = []
    while (!this.at('}')) {
      if (this.peek().type === 'eof') throw new LysError('花括号没有闭合', this.peek().pos)
      body.push(this.parseStatement())
    }
    this.expect('}')
    return body
  }

  /**
   * 语句分派。
   * 关键字语句全在这里识别；剩下的都当表达式语句（包括裸函数调用）。
   * 分号可选：`eat(';')` 吃不到也不会报错，便于写单行脚本。
   */
  private parseStatement(): Stmt {
    const token = this.peek()
    if (token.type === 'keyword') {
      switch (token.value) {
        case 'let': {
          this.next()
          const name = this.expectIdent('变量名')
          // 声明必须带初值：没有 `let x` 这种「先声明后赋值」，避免未定义值在作用域里游荡。
          this.expect('=')
          const value = this.parseExpression()
          this.eat(';')
          return { kind: 'let', name: name.value, value, pos: token.pos }
        }
        case 'set': {
          this.next()
          // 目标可以是变量、属性或下标：set 歌单.title = ... / set list[0] = ...
          const target = this.parsePostfix()
          this.expect('=')
          const value = this.parseExpression()
          this.eat(';')
          return { kind: 'set', target, value, pos: token.pos }
        }
        case 'fn': {
          this.next()
          const name = this.expectIdent('函数名')
          this.expect('(')
          const params: string[] = []
          if (!this.at(')')) {
            do {
              params.push(this.expectIdent('参数名').value)
            } while (this.eat(','))
          }
          this.expect(')')
          const body = this.parseBlock()
          return { kind: 'fn', name: name.value, params, body, pos: token.pos }
        }
        case 'if': {
          this.next()
          this.expect('(')
          const test = this.parseExpression()
          this.expect(')')
          const then = this.parseBlock()
          let otherwise: Stmt[] | null = null
          if (this.eat('else')) {
            // `else if` 不再要求花括号：把它包成单语句块，解释器只需处理一个列表。
            otherwise = this.at('if') ? [this.parseStatement()] : this.parseBlock()
          }
          return { kind: 'if', test, then, otherwise, pos: token.pos }
        }
        case 'for': {
          this.next()
          // 只有 `for x in 可迭代`，没有 C 风格三段式；迭代语义由解释器决定。
          const name = this.expectIdent('循环变量名')
          this.expect('in')
          const iterable = this.parseExpression()
          const body = this.parseBlock()
          return { kind: 'for', name: name.value, iterable, body, pos: token.pos }
        }
        case 'while': {
          this.next()
          this.expect('(')
          const test = this.parseExpression()
          this.expect(')')
          const body = this.parseBlock()
          return { kind: 'while', test, body, pos: token.pos }
        }
        case 'break':
          this.next()
          this.eat(';')
          return { kind: 'break', pos: token.pos }
        case 'continue':
          this.next()
          this.eat(';')
          return { kind: 'continue', pos: token.pos }
        case 'return': {
          this.next()
          // 允许裸 `return`：下一个是 `;` 或 `}` 时不解析表达式，交给解释器返回 null。
          const value = this.at(';') || this.at('}') ? null : this.parseExpression()
          this.eat(';')
          return { kind: 'return', value, pos: token.pos }
        }
        default:
          break
      }
    }

    const value = this.parseExpression()
    this.eat(';')
    return { kind: 'expr', value, pos: token.pos }
  }

  /**
   * 表达式优先级阶梯（从低到高）：
   * `||` → `&&` → `==/!=` → 大小比较 → 加减 → 乘除取模 → 一元 `-!` → 后缀。
   * 全部左结合，没有幂运算、没有三元、没有赋值表达式。
   * 想加新运算符，就在对应层级插一层，并同步 lexer 的 PUNCT 表。
   */
  private parseExpression(): Expr {
    return this.parseOr()
  }

  private parseOr(): Expr {
    let left = this.parseAnd()
    while (this.at('||')) {
      const token = this.next()
      left = { kind: 'logical', op: '||', left, right: this.parseAnd(), pos: token.pos }
    }
    return left
  }

  private parseAnd(): Expr {
    let left = this.parseEquality()
    while (this.at('&&')) {
      const token = this.next()
      left = { kind: 'logical', op: '&&', left, right: this.parseEquality(), pos: token.pos }
    }
    return left
  }

  private parseEquality(): Expr {
    let left = this.parseRelational()
    while (this.at('==') || this.at('!=')) {
      const token = this.next()
      left = { kind: 'binary', op: token.value as BinaryOp, left, right: this.parseRelational(), pos: token.pos }
    }
    return left
  }

  private parseRelational(): Expr {
    let left = this.parseAdditive()
    while (this.at('<') || this.at('<=') || this.at('>') || this.at('>=')) {
      const token = this.next()
      left = { kind: 'binary', op: token.value as BinaryOp, left, right: this.parseAdditive(), pos: token.pos }
    }
    return left
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative()
    while (this.at('+') || this.at('-')) {
      const token = this.next()
      left = { kind: 'binary', op: token.value as BinaryOp, left, right: this.parseMultiplicative(), pos: token.pos }
    }
    return left
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary()
    while (this.at('*') || this.at('/') || this.at('%')) {
      const token = this.next()
      left = { kind: 'binary', op: token.value as BinaryOp, left, right: this.parseUnary(), pos: token.pos }
    }
    return left
  }

  private parseUnary(): Expr {
    // 一元运算符递归自身，因此 `--x` 是合法的「负负得正」，而 `!-x` 也能解析。
    if (this.at('-') || this.at('!')) {
      const token = this.next()
      return { kind: 'unary', op: token.value as '-' | '!', operand: this.parseUnary(), pos: token.pos }
    }
    return this.parsePostfix()
  }

  /**
   * 后缀链：`a.b`、`a[b]`、`f(...)` 可以任意串联（`a.b[0].c()`）。
   * 点号属性在这里就过滤保留名；下标是动态的，运行时会再检查一次。
   */
  private parsePostfix(): Expr {
    let value = this.parsePrimary()
    for (;;) {
      if (this.at('.')) {
        const token = this.next()
        const name = this.peek()
        if (name.type !== 'ident') throw new LysError('点号后面要跟属性名', name.pos)
        this.index += 1
        if (RESERVED_MEMBERS.has(name.value)) {
          throw new LysError(`属性名「${name.value}」被保留`, name.pos)
        }
        value = { kind: 'member', object: value, name: name.value, pos: token.pos }
        continue
      }
      if (this.at('[')) {
        const token = this.next()
        const index = this.parseExpression()
        this.expect(']')
        value = { kind: 'index', object: value, index, pos: token.pos }
        continue
      }
      if (this.at('(')) {
        const token = this.next()
        const args: Expr[] = []
        if (!this.at(')')) {
          do {
            args.push(this.parseExpression())
          } while (this.eat(','))
        }
        this.expect(')')
        value = { kind: 'call', callee: value, args, pos: token.pos }
        continue
      }
      return value
    }
  }

  /**
   * 基础值：数字/字符串/布尔/null/标识符/括号/列表/映射。
   * 列表与映射允许空，`[a, b,]` 这种尾逗号会被 `while (eat(','))` 吃掉后
   * 再期望右括号，因此尾逗号是合法的。
   */
  private parsePrimary(): Expr {
    const token = this.peek()
    if (token.type === 'number') {
      this.index += 1
      return { kind: 'number', value: Number(token.value), pos: token.pos }
    }
    if (token.type === 'string') {
      this.index += 1
      return { kind: 'string', value: token.value, pos: token.pos }
    }
    if (token.type === 'keyword') {
      if (token.value === 'true' || token.value === 'false') {
        this.index += 1
        return { kind: 'boolean', value: token.value === 'true', pos: token.pos }
      }
      if (token.value === 'null') {
        this.index += 1
        return { kind: 'null', pos: token.pos }
      }
    }
    if (token.type === 'ident') {
      this.index += 1
      return { kind: 'ident', name: token.value, pos: token.pos }
    }
    if (this.at('(')) {
      this.next()
      const value = this.parseExpression()
      this.expect(')')
      return value
    }
    if (this.at('[')) {
      this.next()
      const items: Expr[] = []
      if (!this.at(']')) {
        do {
          items.push(this.parseExpression())
        } while (this.eat(','))
      }
      this.expect(']')
      return { kind: 'list', items, pos: token.pos }
    }
    if (this.at('{')) {
      this.next()
      const entries: { key: string; value: Expr }[] = []
      if (!this.at('}')) {
        do {
          const keyToken = this.peek()
          // 键只能用裸标识符或字符串字面量；数字键、表达式键一律拒绝，保证键可静态枚举。
          if (keyToken.type !== 'ident' && keyToken.type !== 'string') {
            throw new LysError('映射的键要写成 名字: 值 或 "名字": 值', keyToken.pos)
          }
          this.index += 1
          if (RESERVED_MEMBERS.has(keyToken.value)) {
            throw new LysError(`键名「${keyToken.value}」被保留`, keyToken.pos)
          }
          this.expect(':')
          entries.push({ key: keyToken.value, value: this.parseExpression() })
        } while (this.eat(','))
      }
      this.expect('}')
      return { kind: 'map', entries, pos: token.pos }
    }

    throw new LysError(`这里需要一个值，实际是「${token.value || '文件结尾'}」`, token.pos)
  }
}

/** 对外唯一入口：源码字符串 → AST。词法/语法错误都以 LysError 抛出，带行列位置。 */
export function parse(source: string): Program {
  return new Parser(tokenize(source)).parseProgram()
}
