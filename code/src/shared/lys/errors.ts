/**
 * Lyra · errors
 *
 * Lys 错误类型：带源码位置、阶段与可读消息，供编译器和解释器共用。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

export interface Pos {
  line: number
  column: number
}

/** 语言层的错误统一带行列号，报错要能指到具体那一个字 */
export class LysError extends Error {
  readonly line: number
  readonly column: number

  constructor(message: string, pos: Pos) {
    super(`${message}（第 ${pos.line} 行第 ${pos.column} 列）`)
    this.name = 'LysError'
    this.line = pos.line
    this.column = pos.column
  }
}
