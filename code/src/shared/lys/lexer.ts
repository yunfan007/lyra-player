/**
 * Lyra · lexer
 *
 * Lys 词法分析：把源码切成 token，处理注释、字符串、数字、标识符与运算符。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import { LysError, type Pos } from './errors'

export type TokenType = 'number' | 'string' | 'ident' | 'keyword' | 'punct' | 'eof'

/**
 * 一个词法单元。
 * `value` 对字符串是「已解转义后的内容」，对数字是原始字面量（解析器再转 number），
 * 对标识符/关键字/运算符是原文。`pos` 指向 token 第一个字符，报错时用它定位行列。
 */
export interface Token {
  type: TokenType
  value: string
  pos: Pos
}

/** 关键字刻意很少：没有 class / new / this / async / try，因为它们都通向"语言之外" */
const KEYWORDS = new Set([
  'let',
  'set',
  'fn',
  'if',
  'else',
  'for',
  'in',
  'while',
  'break',
  'continue',
  'return',
  'true',
  'false',
  'null'
])

/**
 * 运算符/标点表。
 *
 * 注意顺序：匹配时用 `PUNCT.find` 从头扫，多字符运算符必须排在单字符前面，
 * 否则 `==` 会先被 `=` 吃掉。新增运算符时把它插到对应前缀之前。
 */
const PUNCT = [
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  ',',
  ';',
  ':',
  '.',
  '=',
  '<',
  '>',
  '+',
  '-',
  '*',
  '/',
  '%',
  '!'
]

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_'
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch)
}

/**
 * 扫描整个源码。
 *
 * 单遍、无回溯：每个分支消费至少一个字符，保证循环一定前进。
 * 遇到无法识别的内容立刻抛 `LysError`，不做「跳过继续」——脚本里静默吞错
 * 比直接失败更难排查。
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  let line = 1
  let column = 1

  const here = (): Pos => ({ line, column })

  /** 前进 N 个字符，同时维护行列；换行后列号重置为 1。 */
  const advance = (count = 1): void => {
    for (let i = 0; i < count; i += 1) {
      if (source[index] === '\n') {
        line += 1
        column = 1
      } else {
        column += 1
      }
      index += 1
    }
  }

  while (index < source.length) {
    const ch = source[index]

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance()
      continue
    }

    // 注释：// 与 # 都认，块注释只做最简单的成对匹配
    // 行注释吃到行尾（保留换行给下一轮处理）；块注释不嵌套，遇到 `*/` 即结束。
    if (ch === '#' || (ch === '/' && source[index + 1] === '/')) {
      while (index < source.length && source[index] !== '\n') advance()
      continue
    }
    if (ch === '/' && source[index + 1] === '*') {
      const start = here()
      advance(2)
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) advance()
      if (index >= source.length) throw new LysError('块注释没有闭合', start)
      advance(2)
      continue
    }

    if (isDigit(ch)) {
      const start = here()
      let raw = ''
      // 允许小数点，但语法上不校验「只能有一个点」；`1.2.3` 会由 Number() 判成 NaN 后报错。
      while (index < source.length && (isDigit(source[index]) || source[index] === '.')) {
        raw += source[index]
        advance()
      }
      if (source[index] === '_') {
        // 1_000 这种写法直接拒掉：脚本里没有理由需要它，含糊不如不给
        throw new LysError('数字里不要写下划线', here())
      }
      const value = Number(raw)
      if (!Number.isFinite(value)) throw new LysError(`数字格式不对：${raw}`, start)
      tokens.push({ type: 'number', value: raw, pos: start })
      continue
    }

    if (ch === '"' || ch === "'") {
      const quote = ch
      const start = here()
      advance()
      let text = ''
      // 字符串不允许跨行：换行即报「没有闭合」，避免一个漏引号把后续几十行吞掉。
      while (index < source.length && source[index] !== quote) {
        if (source[index] === '\\') {
          const next = source[index + 1]
          const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }
          if (next === undefined || !(next in escapes)) {
            throw new LysError(`不认识的转义 \\${next ?? ''}`, here())
          }
          text += escapes[next]
          advance(2)
          continue
        }
        if (source[index] === '\n') throw new LysError('字符串没有闭合', start)
        text += source[index]
        advance()
      }
      if (index >= source.length) throw new LysError('字符串没有闭合', start)
      advance()
      tokens.push({ type: 'string', value: text, pos: start })
      continue
    }

    if (isIdentStart(ch)) {
      const start = here()
      let name = ''
      // 标识符只允许 ASCII 字母/数字/下划线；中文变量名会在这里报「不认识的字符」。
      while (index < source.length && isIdentPart(source[index])) {
        name += source[index]
        advance()
      }
      tokens.push({ type: KEYWORDS.has(name) ? 'keyword' : 'ident', value: name, pos: start })
      continue
    }

    // 运算符/标点：按表顺序找第一个能匹配的前缀，因此长运算符在前。
    const punct = PUNCT.find((p) => source.startsWith(p, index))
    if (punct) {
      tokens.push({ type: 'punct', value: punct, pos: here() })
      advance(punct.length)
      continue
    }

    throw new LysError(`不认识的字符「${ch}」`, here())
  }

  // 解析器依赖 EOF 判断「还有没有 token」，所以即使源码为空也要补一个。
  tokens.push({ type: 'eof', value: '', pos: here() })
  return tokens
}
