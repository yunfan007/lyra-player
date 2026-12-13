/**
 * Lyra · bus
 *
 * 渲染进程内的事件总线：用于跨组件传递播放、滚动、刷新等轻量事件。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

type Handler = (payload?: unknown) => void

const handlers = new Map<string, Set<Handler>>()

/**
 * 订阅事件，返回取消函数。
 * 事件名用字符串而不是枚举：跨页面的临时事件（locate-current、select-all）
 * 没必要都进共享类型，保持轻量。
 */
export function onBus(event: string, handler: Handler): () => void {
  if (!handlers.has(event)) handlers.set(event, new Set())
  handlers.get(event)!.add(handler)
  return () => handlers.get(event)?.delete(handler)
}

/** 同步派发；某个订阅者抛错会中断后续订阅，因此处理器内部要自行兜底。 */
export function emitBus(event: string, payload?: unknown): void {
  handlers.get(event)?.forEach((handler) => handler(payload))
}
