import data from '../data/library.json'

export interface Material { id: string; name: string; stepdownPct: number; stepoverPct: number }
export interface Tool {
  id: string; name: string; diameter: number; flutes: number; type: string; toolNumber: number
  feed: Record<string, number>
}
export interface CutParams {
  rpm: number
  /** inches / minute */
  feedXY: number
  feedPlunge: number
  /** percent of tool diameter */
  stepdownPct: number
  stepoverPct: number
}

export const materials = data.materials as Material[]
// Tool numbers follow diameter: smallest = 1, next = 2, ... (written to the ShopBot file as &Tool = n).
export const tools: Tool[] = [...data.tools]
  .sort((a, b) => a.diameter - b.diameter)
  .map((t, i) => ({ ...(t as Omit<Tool, 'toolNumber'>), toolNumber: i + 1 }))

export function paramsFor(tool: Tool, material: Material): CutParams {
  const feedXY = tool.feed[material.id]
  return {
    rpm: data.defaults.rpm,
    feedXY,
    feedPlunge: feedXY * data.defaults.plungeFactor,
    stepdownPct: material.stepdownPct,
    stepoverPct: material.stepoverPct,
  }
}
