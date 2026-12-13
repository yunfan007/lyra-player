/**
 * Lyra · ast
 *
 * Lys 抽象语法树：表达式、语句、函数与程序节点的纯类型定义。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import type { Pos } from './errors'

/**
 * 表达式节点。
 *
 * 每个节点都带 `pos`（token 起始行列），解释器只透传不修改；
 * 新增节点必须同步 lexer/parser/interp 三处，否则会出现「能解析但执行到
 * default 分支静默返回 normal」的情况。
 *
 * 分组：字面量（number/string/boolean/null）、容器（list/map）、
 * 访问（ident/member/index）、调用（call）、运算（unary/binary/logical）。
 */
export type Expr =
  | { kind: 'number'; value: number; pos: Pos }
  | { kind: 'string'; value: string; pos: Pos }
  | { kind: 'boolean'; value: boolean; pos: Pos }
  | { kind: 'null'; pos: Pos }
  | { kind: 'list'; items: Expr[]; pos: Pos }
  | { kind: 'map'; entries: { key: string; value: Expr }[]; pos: Pos }
  | { kind: 'ident'; name: string; pos: Pos }
  | { kind: 'member'; object: Expr; name: string; pos: Pos }
  | { kind: 'index'; object: Expr; index: Expr; pos: Pos }
  | { kind: 'call'; callee: Expr; args: Expr[]; pos: Pos }
  | { kind: 'unary'; op: '-' | '!'; operand: Expr; pos: Pos }
  | { kind: 'binary'; op: BinaryOp; left: Expr; right: Expr; pos: Pos }
  | { kind: 'logical'; op: '&&' | '||'; left: Expr; right: Expr; pos: Pos }

/** 二元运算符集合；`&&`/`||` 单独放在 logical 节点，因为它们要短路、返回原值。 */
export type BinaryOp = '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>='

/**
 * 语句节点。
 *
 * 控制流没有 `switch`/`try`/`throw`：错误只能由宿主 API 抛出，
 * 脚本侧用 if 处理返回值。`fn`/`if`/`for`/`while` 的 body 都是语句数组，
 * 解释器直接顺序执行，不再包一层 Block 节点。
 */
export type Stmt =
  | { kind: 'let'; name: string; value: Expr; pos: Pos }
  | { kind: 'set'; target: Expr; value: Expr; pos: Pos }
  | { kind: 'fn'; name: string; params: string[]; body: Stmt[]; pos: Pos }
  | { kind: 'if'; test: Expr; then: Stmt[]; otherwise: Stmt[] | null; pos: Pos }
  | { kind: 'for'; name: string; iterable: Expr; body: Stmt[]; pos: Pos }
  | { kind: 'while'; test: Expr; body: Stmt[]; pos: Pos }
  | { kind: 'break'; pos: Pos }
  | { kind: 'continue'; pos: Pos }
  | { kind: 'return'; value: Expr | null; pos: Pos }
  | { kind: 'expr'; value: Expr; pos: Pos }

/** 一个脚本文件解析后的顶层语句列表；空数组表示空脚本，合法。 */
export interface Program {
  body: Stmt[]
}
