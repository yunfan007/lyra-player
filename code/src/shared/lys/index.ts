/**
 * Lyra · index
 *
 * Lys 编译入口：词法、语法、解释器的对外门面，以及扩展脚本的编译缓存。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import type { Program } from './ast'
import { parse } from './parser'
import { LysError } from './errors'

export { LysError } from './errors'
export type { Pos } from './errors'
export type { Program } from './ast'
export { Interpreter, isScriptFunction, type HostBindings, type InterpreterOptions } from './interp'
export { parse } from './parser'
export { tokenize } from './lexer'
export { toLys, toHost, toText, truthy, typeName, isMap, isCallable, makeMap, markCallable } from './values'
export type { LysValue, LysMap, LysCallable } from './values'

/** 编译（= 词法 + 语法）。运行期错误由 Interpreter 抛，同样带行列号 */
export function compile(source: string): Program {
  try {
    return parse(source)
  } catch (err) {
    // 括号嵌套几千层会把递归压爆；这属于脚本错误，不该让主进程看到 RangeError
    if (err instanceof RangeError) throw new LysError('脚本嵌套太深，无法解析', { line: 1, column: 1 })
    throw err
  }
}

export const LYS_LANGUAGE_NAME = 'Lys'
export const LYS_ENTRY_EXTENSION = '.lys'
