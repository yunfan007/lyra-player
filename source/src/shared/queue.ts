/**
 * 双击一首歌时，它到底该插到哪儿。
 *
 * 抽成纯函数是因为这段逻辑有三个分支（空队列由调用方处理、已在队列、插到当前曲之后），
 * 在 UI 里靠手点很难覆盖全，放进单测里跑更划算。
 */
export interface QueuePlacement {
  /** 播放位置：插完之后这首曲子的下标 */
  index: number
  /** 需要插入的位置；已有同 id 时为 null（直接跳转，不重复入队） */
  insertAt: number | null
}

export function placeInQueue(queueIds: number[], trackId: number, currentIndex: number): QueuePlacement {
  const existing = queueIds.indexOf(trackId)
  if (existing >= 0) return { index: existing, insertAt: null }

  const insertAt = currentIndex < 0 ? 0 : Math.min(currentIndex + 1, queueIds.length)
  return { index: insertAt, insertAt }
}
