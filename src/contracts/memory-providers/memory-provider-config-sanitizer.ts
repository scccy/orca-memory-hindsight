import type {
  MemoryProviderConfigField,
  MemoryProviderConfigValue
} from './memory-provider-schemas.js'

export type BotNativeMemory = { on: boolean }

/** Absent nativeMemory means enabled for 100% backward compatibility with existing bots. */
export function botNativeMemoryOn(
  bot: { nativeMemory?: BotNativeMemory } | null | undefined
): boolean {
  return bot?.nativeMemory?.on ?? true
}

/** Strips fields marked `secret: true` so plaintext credentials never persist into bot.json or config.json. */
export function stripSecretConfigFields(
  config: Readonly<Record<string, MemoryProviderConfigValue>> | undefined,
  schema: readonly Pick<MemoryProviderConfigField, 'key' | 'secret'>[]
): Record<string, MemoryProviderConfigValue> {
  if (!config) {
    return {}
  }
  const secretKeys = new Set(schema.filter((field) => field.secret).map((field) => field.key))
  const clean: Record<string, MemoryProviderConfigValue> = {}
  for (const [key, value] of Object.entries(config)) {
    if (!secretKeys.has(key)) {
      clean[key] = value
    }
  }
  return clean
}
