/**
 * 模型目录：面板要的模型列表 + 推理档位。
 *
 * `llm.listModels` 只给 id/name，推理档位要逐模型问 `resolveModelInfo`
 * （官方模型选择器也是这么拿的）。面板每次渲染都会拉一遍，所以档位结果
 * 缓存几分钟，避免反复问 adapter。
 */

/** 档位元数据缓存多久（毫秒）。 */
const EFFORT_CACHE_MS = 5 * 60 * 1000
/** key = `${provider}\n${model}`。 */
const EFFORT_CACHE = new Map()

/**
 * 问一个模型它有哪些推理档位。adapter 不支持或调用失败都按「没有档位」处理。
 * @param llm - DSH 的 llm 服务。
 * @param provider - provider route。
 * @param model - 模型 id。
 * @returns `{ efforts: [{id,name}], defaultEffort }` 或 null。
 */
async function readReasoning(llm, provider, model) {
  if (typeof llm.resolveModelInfo !== 'function') return null
  const key = `${provider}\n${model}`
  const cached = EFFORT_CACHE.get(key)
  if (cached !== undefined && Date.now() - cached.at < EFFORT_CACHE_MS) return cached.reasoning
  let reasoning = null
  try {
    reasoning = (await llm.resolveModelInfo(provider, model))?.reasoning ?? null
  } catch {
    reasoning = null
  }
  EFFORT_CACHE.set(key, { at: Date.now(), reasoning })
  return reasoning
}

/**
 * 把 llm 服务展开成面板用的分组；某个 provider 取不到就跳过。
 * @param llm - DSH 的 llm 服务。
 * @returns `{ provider, name, models: [{ id, name, efforts, defaultEffort }] }[]`
 */
export async function describeLlmModels(llm) {
  if (!llm?.listProviders || !llm?.listModels) return []
  const groups = []
  for (const provider of llm.listProviders()) {
    try {
      const models = await llm.listModels(provider.id)
      const entries = []
      for (const model of models) {
        const reasoning = await readReasoning(llm, provider.id, model.id)
        const efforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : []
        entries.push({
          id: model.id,
          name: model.name ?? model.id,
          // 推理等级跟着模型一起下发：面板只在模型声明了档位时才显示下拉。
          efforts: efforts
            .filter((effort) => typeof effort?.id === 'string' && effort.id !== '')
            .map((effort) => ({ id: effort.id, name: effort.name ?? effort.id })),
          defaultEffort: typeof reasoning?.defaultEffort === 'string' ? reasoning.defaultEffort : '',
        })
      }
      groups.push({ provider: provider.id, name: provider.name ?? provider.id, models: entries })
    } catch {
      // 某个 provider 取不到就跳过，别拖垮整个下拉
    }
  }
  return groups
}
