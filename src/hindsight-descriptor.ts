import type { MemoryProviderCapabilities, MemoryProviderDescriptor } from './memory-provider-spi.js'

export const HINDSIGHT_CAPABILITIES: MemoryProviderCapabilities = {
  autoInject: true,
  autoRetain: true,
  sharedKnowledgeBase: true,
  autoProvisionBotKey: true,
  hierarchicalRead: true,
  uriGuard: false,
  deepReflect: true,
  managedPages: true,
  nativeAclIsolation: false,
  sharedChannelIsolation: true,
  degradedFallback: true
}

export const HINDSIGHT_PROVIDER_DESCRIPTOR: MemoryProviderDescriptor = {
  id: 'hindsight',
  pluginId: 'memory-hindsight',
  name: 'Hindsight',
  version: '0.1.0',
  summary:
    'Hindsight Memory Banks (L1+L2 per_tag), Linked Project Knowledge Banks (L3 RO), and Orca Local Staging (L4).',
  capabilities: HINDSIGHT_CAPABILITIES,
  dshConflictHooks: {
    pluginIds: ['hindsight', 'hindsight-coding-agents'],
    envFlags: {
      HINDSIGHT_CODING_AGENTS_DISABLED: '1'
    }
  },
  adminConfigSchema: [
    {
      key: 'endpoint',
      label: 'Hindsight Endpoint',
      type: 'url',
      defaultValue: 'http://127.0.0.1:8888',
      placeholder: 'http://127.0.0.1:8888',
      required: true
    },
    {
      key: 'adminToken',
      label: 'Admin API Token',
      type: 'string',
      secret: true,
      required: false
    },
    {
      key: 'reflectTimeoutMs',
      label: 'Reflect Timeout (ms)',
      type: 'string',
      defaultValue: '5000',
      required: false
    },
    {
      key: 'extractionMode',
      label: 'Extraction Mode',
      type: 'select',
      options: [
        { value: 'concise', label: 'Concise' },
        { value: 'verbose', label: 'Verbose' },
        { value: 'verbatim', label: 'Verbatim' },
        { value: 'chunks', label: 'Chunks' }
      ],
      defaultValue: 'concise',
      required: false
    }
  ],
  botConfigSchema: [
    {
      key: 'memoryBankId',
      label: 'Target Memory Bank ID',
      type: 'string',
      placeholder: 'Auto-create per bot (orca::bot::<botId>)',
      description:
        'Bind this bot to an existing Hindsight bank ID, or leave blank to auto-create orca::bot::<botId>.',
      dynamicOptions: true,
      allowCustomValue: true,
      uniquePerBot: true,
      required: false
    },
    {
      key: 'botKey',
      label: 'Bot Scoped Key',
      type: 'string',
      secret: true,
      required: false
    },
    {
      key: 'autoInjectMode',
      label: 'Injection Strategy',
      type: 'select',
      options: [
        { value: 'auto', label: 'Auto (Reflect -> Pages -> Recall)' },
        { value: 'pages', label: 'Managed Pages' },
        { value: 'recall', label: 'Direct Recall' },
        { value: 'off', label: 'Off' }
      ],
      defaultValue: 'recall',
      required: false
    },
    {
      key: 'syncCodingTemplate',
      label: 'Sync coding template',
      type: 'boolean',
      description:
        'Apply coding missions and extraction strategies to the selected bank on setup and writes, even if the bank already exists.',
      defaultValue: false,
      required: false
    }
  ]
}
