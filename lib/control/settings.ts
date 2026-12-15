// 控制台「设置」页面结构（数据驱动）。
// 层级：一级分组 → 二级页 → 开关/单选/输入。

export type Risk = 'safe' | 'careful' | 'money' | 'danger';

export interface Opt { value: string; label: string }

export type Item =
  | { type: 'toggle'; key: string; label: string; desc?: string; risk?: Risk; invert?: boolean; def?: boolean }
  | { type: 'select'; key: string; label: string; desc?: string; options: Opt[]; risk?: Risk }
  | { type: 'number'; key: string; label: string; desc?: string; unit?: string; min?: number; max?: number; step?: number; risk?: Risk }
  | { type: 'text'; key: string; label: string; desc?: string; placeholder?: string; secret?: boolean; risk?: Risk }
  | { type: 'info'; key: string; label: string; desc?: string }
  | { type: 'action'; actionId: string; label: string; desc?: string; risk?: Risk }
  | { type: 'actionInput'; actionId: string; label: string; desc?: string; placeholder?: string; risk?: Risk }
  | { type: 'link'; page: string; label: string; desc?: string };

export interface Section { title?: string; note?: string; items: Item[] }
export interface Page { id: string; title: string; sections: Section[] }

export const PAGES: Page[] = [
  // ============================ 首页 ============================
  {
    id: 'root',
    title: '设置',
    sections: [
      {
        items: [
          { type: 'link', page: 'tools', label: '快捷操作', desc: '常用维护与诊断' },
        ],
      },
      {
        title: '知识库',
        items: [
          { type: 'link', page: 'search', label: '搜索与问答', desc: '检索模式、召回与排序' },
          { type: 'link', page: 'embedding', label: '向量检索', desc: '语义搜索与嵌入模型' },
          { type: 'link', page: 'sync', label: '同步与导入', desc: '内容来源与写入方式' },
          { type: 'link', page: 'quality', label: '内容质量', desc: '校验与过滤规则' },
        ],
      },
      {
        title: '智能',
        items: [
          { type: 'link', page: 'models_hub', label: '模型', desc: '服务商与各模型槽位，一键应用' },
          { type: 'link', page: 'facts', label: '记忆与事实', desc: '事实抽取与回写' },
          { type: 'link', page: 'dream', label: '夜间任务', desc: '周期综合与自动化' },
        ],
      },
      {
        title: '连接与费用',
        items: [
          { type: 'link', page: 'mcp', label: '外部连接', desc: 'MCP 对外能力' },
          { type: 'link', page: 'cost', label: '花费控制', desc: '预算与预授权' },
          { type: 'link', page: 'keys', label: '密钥', desc: 'API 密钥与账号' },
        ],
      },
      {
        title: '系统',
        items: [
          { type: 'link', page: 'system', label: '备份与升级', desc: '备份检查与自升级' },
          { type: 'link', page: 'about', label: '关于本机', desc: '引擎、数据库与版本' },
          { type: 'link', page: 'advanced', label: '高级设置', desc: '细项配置' },
        ],
      },
    ],
  },

  // ============================ 快捷操作 ============================
  {
    id: 'tools',
    title: '快捷操作',
    sections: [
      {
        title: '诊断',
        items: [
          { type: 'action', actionId: 'doctor', label: '运行健康体检', desc: '执行一次完整自检', risk: 'safe' },
          { type: 'action', actionId: 'status', label: '查看状态', desc: '引擎与连接信息', risk: 'safe' },
          { type: 'action', actionId: 'health', label: '健康评分', risk: 'safe' },
          { type: 'action', actionId: 'stats', label: '统计信息', desc: '内容与索引数量', risk: 'safe' },
          { type: 'action', actionId: 'check-update', label: '检查更新', desc: '仅检查，不自动升级', risk: 'safe' },
        ],
      },
      {
        title: '知识库',
        items: [
          { type: 'actionInput', actionId: 'search', label: '检索', desc: '输入关键词执行一次检索', placeholder: '关键词', risk: 'safe' },
          { type: 'action', actionId: 'list', label: '列出条目', risk: 'safe' },
          { type: 'action', actionId: 'export', label: '导出备份', risk: 'safe' },
          { type: 'action', actionId: 'sync', label: '同步', desc: '同步最新内容', risk: 'careful' },
          { type: 'actionInput', actionId: 'import', label: '导入目录', placeholder: '目录路径', risk: 'careful' },
        ],
      },
      {
        title: '维护',
        items: [
          { type: 'action', actionId: 'embed', label: '重建向量索引', desc: '调用嵌入接口，产生费用', risk: 'money' },
          { type: 'action', actionId: 'repair', label: '修复已知问题', risk: 'careful' },
          { type: 'action', actionId: 'lint', label: '检查内容格式', risk: 'safe' },
          { type: 'action', actionId: 'orphans', label: '查找孤立条目', risk: 'safe' },
        ],
      },
    ],
  },

  // ============================ 搜索 ============================
  {
    id: 'search',
    title: '搜索与问答',
    sections: [
      {
        title: '搜索模式',
        note: '搜索模式会一次性设定多数检索参数。',
        items: [
          {
            type: 'select', key: 'search.mode', label: '模式',
            options: [
              { value: 'conservative', label: '保守' },
              { value: 'balanced', label: '均衡（默认）' },
              { value: 'tokenmax', label: '最大化' },
            ],
          },
        ],
      },
      {
        title: '召回',
        items: [
          { type: 'toggle', key: 'search.expansion', label: '查询扩展', desc: '将查询改写为多个变体', risk: 'money' },
          { type: 'toggle', key: 'search.reranker.enabled', label: '重排序', desc: '使用重排序模型', risk: 'money' },
          { type: 'number', key: 'search.searchLimit', label: '单次返回条数', unit: '条', min: 1, max: 50 },
          { type: 'toggle', key: 'search.cache.enabled', label: '结果缓存' },
        ],
      },
      {
        title: '费用与安全',
        items: [
          { type: 'toggle', key: 'search.mcp_keyword_only', label: 'MCP 仅关键词检索', desc: '限制外部调用产生费用', def: true },
          { type: 'toggle', key: 'search.crag_think', label: '弱结果时 LLM 复核', risk: 'money' },
          { type: 'toggle', key: 'search.crag_escalation', label: '弱结果时升级重检', risk: 'money' },
        ],
      },
      { items: [{ type: 'link', page: 'search_adv', label: '高级搜索设置' }] },
    ],
  },

  // ============================ 向量检索 ============================
  {
    id: 'embedding',
    title: '向量检索',
    sections: [
      {
        note: '启用语义检索需先配置 Voyage 密钥。',
        items: [
          { type: 'toggle', key: 'embedding_disabled', label: '语义检索', desc: '关闭时仅按关键词检索', invert: true, risk: 'money' },
          { type: 'text', key: 'embedding_model', label: '嵌入模型', desc: '格式 厂商:模型名', placeholder: '如 voyage:voyage-4' },
          { type: 'number', key: 'embedding_dimensions', label: '向量维度', desc: '修改后需重建索引', risk: 'careful' },
          { type: 'toggle', key: 'embedding_multimodal', label: '多模态嵌入', risk: 'money' },
          { type: 'toggle', key: 'embedding_image_ocr', label: '图片 OCR 嵌入', risk: 'money' },
          { type: 'text', key: 'search_embedding_column', label: '检索向量列', desc: '搜索读取哪一列向量', placeholder: 'embedding' },
        ],
      },
      {
        title: '维护',
        items: [
          { type: 'action', actionId: 'embed', label: '重建向量索引', desc: '产生嵌入接口费用', risk: 'money' },
          { type: 'action', actionId: 'stats', label: '查看索引数量', risk: 'safe' },
        ],
      },
    ],
  },

  // ============================ 模型（统一变量表） ============================
  {
    id: 'models_hub',
    title: '模型',
    sections: [],
  },

  // ============================ 模型 ============================
  {
    id: 'models',
    title: '模型（细项）',
    sections: [
      {
        title: '默认模型',
        note: '格式为 厂商:模型名，留空表示使用默认。',
        items: [
          { type: 'text', key: 'models.default', label: '默认模型', placeholder: '如 anthropic:claude-sonnet-4' },
          { type: 'text', key: 'chat_model', label: '对话模型', placeholder: '如 openai:gpt-5' },
          { type: 'text', key: 'expansion_model', label: '查询扩展模型', placeholder: '如 openai:gpt-5-mini' },
        ],
      },
      {
        title: '模型分层',
        items: [
          { type: 'text', key: 'models.tier.utility', label: '工具层', desc: '简单/批量任务' },
          { type: 'text', key: 'models.tier.reasoning', label: '推理层' },
          { type: 'text', key: 'models.tier.deep', label: '深度层', desc: '复杂任务' },
          { type: 'text', key: 'models.tier.subagent', label: '子代理层' },
        ],
      },
      {
        title: '按任务指定',
        items: [
          { type: 'text', key: 'models.chat', label: '对话' },
          { type: 'text', key: 'models.think', label: '思考' },
          { type: 'text', key: 'models.auto_think', label: '自动思考' },
          { type: 'text', key: 'models.drift', label: '漂移检测' },
          { type: 'text', key: 'models.expansion', label: '查询扩展' },
          { type: 'text', key: 'models.subagent', label: '子代理' },
          { type: 'text', key: 'models.contextual_synopsis', label: '上下文摘要' },
          { type: 'text', key: 'models.brainstorm.judge', label: '头脑风暴评审' },
          { type: 'text', key: 'models.dream.synthesize', label: '夜间综合' },
          { type: 'text', key: 'models.dream.synthesize_verdict', label: '夜间综合判定' },
          { type: 'text', key: 'models.dream.extract_atoms', label: '夜间知识原子抽取' },
          { type: 'text', key: 'models.dream.triage', label: '夜间分诊' },
          { type: 'text', key: 'models.dream.patterns', label: '夜间模式识别' },
          { type: 'text', key: 'models.eval.longmemeval', label: '长上下文评测' },
          { type: 'text', key: 'facts.extraction_model', label: '事实抽取' },
        ],
      },
      {
        title: '其他',
        items: [
          { type: 'text', key: 'models.aliases', label: '模型别名表', placeholder: '别名=真名,...' },
          { type: 'text', key: 'chat_fallback_chain', label: '对话降级链', desc: '主模型不可用时依次尝试' },
        ],
      },
    ],
  },

  // ============================ 记忆与事实 ============================
  {
    id: 'facts',
    title: '记忆与事实',
    sections: [
      {
        title: '抽取与回写',
        items: [
          { type: 'toggle', key: 'facts.extraction_enabled', label: '自动抽取事实', def: true },
          { type: 'select', key: 'memory.auto_writeback', label: '对话回写',
            options: [
              { value: 'off', label: '关闭（默认）' },
              { value: 'salient', label: '仅重要' },
              { value: 'all', label: '全部' },
            ] },
          { type: 'text', key: 'memory.auto_writeback_transient_ttl', label: '短期事实存活时间', desc: '如 3d、12h', placeholder: '3d' },
          { type: 'select', key: 'facts.default_visibility', label: '事实默认可见性',
            options: [ { value: 'private', label: '私有（默认）' }, { value: 'world', label: '公开' } ] },
          { type: 'toggle', key: 'facts.entity_inference', label: '自动推断主语' },
        ],
      },
      {
        title: '自动整理',
        items: [
          { type: 'toggle', key: 'auto_link', label: '自动链接', def: true },
          { type: 'toggle', key: 'auto_chronicle', label: '自动事件（编年史）', def: true },
          { type: 'toggle', key: 'auto_timeline', label: '自动时间线', def: true },
          { type: 'toggle', key: 'loops.extraction_enabled', label: '邮件承诺/决策抽取', def: true },
          { type: 'toggle', key: 'conversation_parser.llm_fallback_enabled', label: '对话解析 LLM 兜底' },
        ],
      },
      {
        title: '预算',
        items: [
          { type: 'number', key: 'facts.drain_budget_usd', label: '单次抽取预算', unit: 'USD' },
          { type: 'number', key: 'facts.drain_daily_budget_usd', label: '每日抽取预算', unit: 'USD' },
          { type: 'number', key: 'facts.drain_max_jobs', label: '任务数上限', unit: '个', min: 1, max: 50 },
        ],
      },
      { items: [{ type: 'link', page: 'facts_adv', label: '高级记忆设置' }] },
    ],
  },

  // ============================ 同步与导入 ============================
  {
    id: 'sync',
    title: '同步与导入',
    sections: [
      {
        title: '来源',
        items: [
          { type: 'info', key: 'sync.repo_path', label: '同步目录' },
          { type: 'text', key: 'sync.exclude', label: '索引排除', desc: 'glob 列表', placeholder: '如 drafts/**, attachments/**' },
          { type: 'toggle', key: 'sync.include_hidden', label: '包含隐藏文件' },
          { type: 'toggle', key: 'sync.write_through', label: '写回文件', desc: '关闭则仅写入数据库', def: true },
          { type: 'toggle', key: 'import.require_configured_root', label: '仅导入已配置根目录', def: true },
        ],
      },
      {
        title: '性能与安全',
        items: [
          { type: 'toggle', key: 'sync.bulk', label: '批量发布', def: true },
          { type: 'number', key: 'sync.bulk_size', label: '批量条数' },
          { type: 'toggle', key: 'sync.federated_v2', label: '联邦同步 v2' },
          { type: 'toggle', key: 'sync.include_working_tree', label: '包含工作区改动' },
          { type: 'toggle', key: 'schema.type_warnings', label: '类型告警', def: true },
          { type: 'number', key: 'sync.cost_gate_min_usd', label: '花费门槛', unit: 'USD' },
        ],
      },
      { items: [{ type: 'link', page: 'sync_adv', label: '高级同步设置' }] },
    ],
  },

  // ============================ 夜间任务 ============================
  {
    id: 'dream',
    title: '夜间任务',
    sections: [
      {
        items: [
          { type: 'text', key: 'cycle.timezone', label: '周期时区', placeholder: 'Asia/Shanghai' },
          { type: 'text', key: 'brain.timezone', label: '时区回退', placeholder: 'Asia/Shanghai' },
          { type: 'select', key: 'dream.synthesize.mode', label: '综合模式',
            options: [ { value: 'oneshot', label: '单次（默认）' }, { value: 'agentic', label: '代理' } ] },
          { type: 'number', key: 'dream.synthesize.inline_concurrency', label: '并发数', min: 1, max: 8 },
          { type: 'number', key: 'dream.breaker.max_dead_submissions', label: '熔断阈值', desc: '0 表示关闭' },
          { type: 'number', key: 'dream.triage.threshold', label: '分诊阈值' },
          { type: 'number', key: 'dream.patterns.lookback_days', label: '模式回看天数', unit: '天', min: 1, max: 90 },
          { type: 'toggle', key: 'cycle.propose_takes.enabled', label: '提炼观点', def: true },
        ],
      },
      { items: [{ type: 'link', page: 'dream_adv', label: '高级夜间设置' }] },
    ],
  },

  // ============================ 内容质量 ============================
  {
    id: 'quality',
    title: '内容质量',
    sections: [
      {
        items: [
          { type: 'toggle', key: 'content_sanity.disabled', label: '内容校验', invert: true, def: true },
          { type: 'toggle', key: 'content_sanity.junk_patterns_enabled', label: '垃圾内容识别', def: true },
          { type: 'toggle', key: 'content_sanity.prose_check_enabled', label: '正文检查' },
          { type: 'number', key: 'content_sanity.bytes_warn', label: '警告阈值', unit: '字节' },
          { type: 'number', key: 'content_sanity.bytes_block', label: '拦截阈值', unit: '字节' },
          { type: 'number', key: 'content_sanity.max_markup_ratio', label: '标记占比上限' },
          { type: 'text', key: 'content_sanity.junk_disposition', label: '垃圾处置方式', desc: '检测到垃圾后的处理方式', placeholder: 'warn 或 block' },
          { type: 'text', key: 'content_sanity.disabled_patterns', label: '禁用的规则', desc: '逗号分隔或 JSON 数组' },
        ],
      },
    ],
  },

  // ============================ 外部连接 ============================
  {
    id: 'mcp',
    title: '外部连接',
    sections: [
      {
        note: 'MCP 用于向外部客户端（Claude、Cursor 等）暴露能力。',
        items: [
          { type: 'toggle', key: 'mcp.publish_skills', label: '发布技能' },
          { type: 'toggle', key: 'mcp.publish_advisor', label: '发布顾问', desc: '暴露版本/任务等诊断信息', risk: 'careful' },
          { type: 'select', key: 'mcp.strict_params', label: '未知参数处理',
            options: [ { value: 'warn', label: '警告（默认）' }, { value: 'reject', label: '拒绝' } ] },
          { type: 'text', key: 'mcp.skills_dir', label: '技能目录', placeholder: '如 skills' },
          { type: 'text', key: 'mcp.result_rows', label: '返回行结构' },
        ],
      },
      {
        title: '远程访问',
        items: [
          { type: 'toggle', key: 'search.mcp_keyword_only', label: '外部仅关键词检索', desc: '限制外部调用产生费用', def: true },
          { type: 'text', key: 'mcp_surface', label: '暴露范围' },
          { type: 'info', key: 'remote_mcp', label: '远程 MCP' },
        ],
      },
    ],
  },

  // ============================ 花费控制 ============================
  {
    id: 'cost',
    title: '花费控制',
    sections: [
      {
        title: '策略',
        items: [
          { type: 'select', key: 'spend.posture', label: '花费策略',
            options: [ { value: 'gated', label: '需确认（默认）' }, { value: 'tokenmax', label: '宽松' } ] },
          { type: 'number', key: 'consent.preapprove.paid.max_usd_per_run', label: '单次预授权上限', unit: 'USD' },
          { type: 'toggle', key: 'consent.preapprove.persistent_install', label: '预授权持久安装' },
        ],
      },
      {
        title: '向量补写',
        items: [
          { type: 'number', key: 'embed.backfill_max_usd', label: '补写总上限', unit: 'USD' },
          { type: 'number', key: 'embed.backfill_max_usd_per_source_24h', label: '单来源 24h 上限', unit: 'USD' },
          { type: 'number', key: 'embed.backfill_cooldown_min', label: '补写冷却', unit: '分钟' },
        ],
      },
      {
        title: '定价',
        items: [
          { type: 'text', key: 'pricing.overrides', label: '定价覆盖', desc: '自建/私有模型手动指定' },
        ],
      },
    ],
  },

  // ============================ 密钥 ============================
  {
    id: 'keys',
    title: '密钥',
    sections: [
      {
        note: '已保存的密钥仅显示为掩码。留空保存即清除。',
        items: [
          { type: 'text', key: 'voyage_api_key', label: 'Voyage', desc: '嵌入（语义检索）', secret: true },
          { type: 'text', key: 'openai_api_key', label: 'OpenAI', secret: true },
          { type: 'text', key: 'anthropic_api_key', label: 'Anthropic', secret: true },
          { type: 'text', key: 'google_api_key', label: 'Google Gemini', secret: true },
          { type: 'text', key: 'dashscope_api_key', label: '阿里云百炼', secret: true },
          { type: 'text', key: 'deepseek_api_key', label: 'DeepSeek', secret: true },
          { type: 'text', key: 'openrouter_api_key', label: 'OpenRouter', secret: true },
          { type: 'text', key: 'together_api_key', label: 'Together AI', secret: true },
          { type: 'text', key: 'litellm_api_key', label: 'LiteLLM', secret: true },
        ],
      },
      {
        title: 'Azure OpenAI',
        items: [
          { type: 'text', key: 'azure_openai_api_key', label: '密钥', secret: true },
          { type: 'text', key: 'azure_openai_endpoint', label: '资源地址' },
          { type: 'text', key: 'azure_openai_deployment', label: '部署名' },
          { type: 'toggle', key: 'azure_openai_use_entra', label: '使用 Entra 认证' },
        ],
      },
    ],
  },

  // ============================ 备份与升级 ============================
  {
    id: 'system',
    title: '备份与升级',
    sections: [
      {
        title: '备份',
        items: [
          { type: 'toggle', key: 'backup.check_enabled', label: '备份检查', def: true },
          { type: 'number', key: 'backup.check_interval_days', label: '检查间隔', unit: '天', min: 1, max: 60 },
          { type: 'toggle', key: 'push.allow_unverified_remote', label: '允许推送到未验证远程', risk: 'danger' },
          { type: 'number', key: 'hooks.stop_push_debounce_min', label: '推送防抖', unit: '分钟' },
        ],
      },
      {
        title: '升级',
        items: [
          { type: 'select', key: 'self_upgrade.mode', label: '升级方式',
            options: [
              { value: 'notify', label: '仅提示（默认）' },
              { value: 'auto', label: '自动升级' },
              { value: 'off', label: '关闭' },
            ] },
          { type: 'text', key: 'self_upgrade.quiet_hours', label: '安静时段', desc: '此期间不自动升级', placeholder: '如 23-8' },
        ],
      },
      {
        title: '性能',
        items: [
          { type: 'toggle', key: 'planner.auto_analyze', label: '自动查询优化', def: true },
          { type: 'number', key: 'health.cache_ttl_ms', label: '健康检查缓存', unit: 'ms', desc: '0 表示禁用' },
        ],
      },
    ],
  },

  // ============================ 关于本机 ============================
  {
    id: 'about',
    title: '关于本机',
    sections: [
      {
        items: [
          { type: 'info', key: 'engine', label: '存储引擎' },
          { type: 'info', key: 'database_url', label: '数据库' },
          { type: 'info', key: 'schema_pack', label: '数据结构' },
          { type: 'info', key: 'version', label: 'gbrain 版本' },
        ],
      },
      {
        title: '自检',
        items: [
          { type: 'action', actionId: 'doctor', label: '运行健康体检', risk: 'safe' },
          { type: 'action', actionId: 'status', label: '查看状态', risk: 'safe' },
          { type: 'action', actionId: 'check-update', label: '检查更新', risk: 'safe' },
        ],
      },
    ],
  },

  // ============================ 高级设置 ============================
  {
    id: 'advanced',
    title: '高级设置',
    sections: [
      {
        note: '细项参数，未确认前请勿随意修改。',
        items: [
          { type: 'link', page: 'search_adv', label: '搜索' },
          { type: 'link', page: 'embedding_adv', label: '向量' },
          { type: 'link', page: 'facts_adv', label: '记忆' },
          { type: 'link', page: 'sync_adv', label: '同步' },
          { type: 'link', page: 'models', label: '模型' },
          { type: 'link', page: 'dream_adv', label: '夜间' },
          { type: 'link', page: 'misc_adv', label: '其他' },
        ],
      },
    ],
  },

  // --------- 搜索细项 ---------
  {
    id: 'search_adv',
    title: '搜索（细项）',
    sections: [
      {
        title: '打分与召回',
        items: [
          { type: 'number', key: 'search.tokenBudget', label: '单次 token 预算' },
          { type: 'number', key: 'search.floor_ratio', label: '分数下限比例' },
          { type: 'number', key: 'search.title_boost', label: '标题加权' },
          { type: 'number', key: 'search.evidence_cosine_floor', label: '证据相似度下限' },
          { type: 'toggle', key: 'search.graph_signals', label: '知识图谱信号' },
          { type: 'toggle', key: 'search.contextual_retrieval', label: '上下文检索', risk: 'money' },
          { type: 'toggle', key: 'search.relational_retrieval', label: '关系检索' },
          { type: 'number', key: 'search.relational_retrieval_depth', label: '关系检索跳数' },
          { type: 'text', key: 'search.source_boosts', label: '来源加权', placeholder: '前缀:系数,...' },
          { type: 'text', key: 'search.intent_patterns', label: '意图规则', placeholder: 'JSON' },
          { type: 'toggle', key: 'search.alias_token_hop', label: '单 token 别名跳转' },
        ],
      },
      {
        title: '重排序',
        items: [
          { type: 'text', key: 'search.reranker.model', label: '重排序模型' },
          { type: 'number', key: 'search.reranker.top_n_in', label: '送入条数' },
          { type: 'number', key: 'search.reranker.top_n_out', label: '输出条数' },
          { type: 'number', key: 'search.reranker.timeout_ms', label: '超时', unit: 'ms' },
        ],
      },
      {
        title: '返回',
        items: [
          { type: 'text', key: 'search.return_unit', label: '返回单位', placeholder: 'auto' },
          { type: 'number', key: 'search.return_window', label: '窗口半径' },
          { type: 'number', key: 'search.return_budget_default', label: '默认返回预算' },
          { type: 'number', key: 'search.return_budget_conversation', label: '对话返回预算' },
          { type: 'number', key: 'search.return_budget_max_remote', label: '远程返回上限' },
        ],
      },
      {
        title: '自适应与截断',
        items: [
          { type: 'toggle', key: 'search.adaptive_return', label: '自适应返回' },
          { type: 'number', key: 'search.adaptive_return_entity_max', label: '实体类返回上限' },
          { type: 'number', key: 'search.adaptive_return_other_max', label: '其他类返回上限' },
          { type: 'number', key: 'search.adaptive_return_min_keep', label: '保底条数' },
          { type: 'toggle', key: 'search.autocut', label: '自动截断' },
          { type: 'number', key: 'search.autocut_jump', label: '截断跳跃步长' },
          { type: 'number', key: 'search.autocut_min_keep', label: '截断保底' },
          { type: 'number', key: 'search.autocut_min_top', label: '最少保留头部' },
        ],
      },
      {
        title: '进阶',
        items: [
          { type: 'number', key: 'search.expansion_variant_budget', label: '扩展变体权重预算' },
          { type: 'number', key: 'search.relational_rerank_pin', label: '关系结果置顶权重' },
          { type: 'number', key: 'search.keyword_arm_confidence_floor', label: '关键词置信度下限' },
          { type: 'select', key: 'search.metadata_boost_gate', label: '元数据加权门',
            options: [ { value: 'always', label: '始终' }, { value: 'lexical', label: '仅关键词' } ] },
          { type: 'toggle', key: 'search.vector_legacy_guard', label: '旧向量路径回滚闸' },
          { type: 'toggle', key: 'search.track_retrieval', label: '记录检索' },
        ],
      },
    ],
  },

  // --------- 向量细项 ---------
  {
    id: 'embedding_adv',
    title: '向量（细项）',
    sections: [
      {
        items: [
          { type: 'text', key: 'embedding_multimodal_model', label: '多模态模型' },
          { type: 'text', key: 'embedding_image_ocr_model', label: 'OCR 模型' },
          { type: 'text', key: 'embedding_query_prefix', label: '查询前缀' },
          { type: 'text', key: 'embedding_columns', label: '向量列定义' },
          { type: 'number', key: 'search.image_query.max_bytes', label: '单图字节上限' },
          { type: 'number', key: 'search.image_query.remote_max_bytes', label: '远程图片上限' },
          { type: 'number', key: 'search.image_query.daily_budget_usd_per_client', label: '客户端每日图搜上限', unit: 'USD' },
          { type: 'toggle', key: 'search.unified_multimodal', label: '统一多模态' },
          { type: 'toggle', key: 'search.unified_multimodal_only', label: '仅统一多模态' },
          { type: 'toggle', key: 'search.cross_modal.llm_intent', label: '跨模态 LLM 意图', risk: 'money' },
          { type: 'number', key: 'search.cross_modal.both_mode_text_weight', label: '图文文本权重' },
          { type: 'number', key: 'search.cross_modal.both_mode_image_weight', label: '图文图片权重' },
          { type: 'number', key: 'search.cache.ttl_seconds', label: '缓存时长', unit: '秒' },
          { type: 'number', key: 'search.cache.similarity_threshold', label: '缓存命中相似度' },
        ],
      },
    ],
  },

  // --------- 记忆细项 ---------
  {
    id: 'facts_adv',
    title: '记忆（细项）',
    sections: [
      {
        items: [
          { type: 'number', key: 'facts.extraction_max_tokens', label: '抽取输出上限', unit: 'tokens' },
          { type: 'toggle', key: 'facts.extraction_junk_filter', label: '抽取垃圾过滤', def: true },
          { type: 'number', key: 'facts.extraction_missing_confidence', label: '缺省置信度' },
          { type: 'text', key: 'facts.extraction_prompt_appendix', label: '抽取提示词附录' },
          { type: 'text', key: 'memory.auto_writeback_notice_shown', label: '回写提示已显示' },
          { type: 'select', key: 'brain.audience', label: '大脑受众',
            options: [ { value: 'personal', label: '个人' }, { value: 'shared', label: '共享' } ] },
          { type: 'text', key: 'emotional_weight.high_tags', label: '高情绪标签' },
          { type: 'text', key: 'emotional_weight.user_holder', label: '情绪持有者' },
          { type: 'number', key: 'takes.bootstrap_budget_usd', label: '观点引导预算', unit: 'USD' },
          { type: 'toggle', key: 'takes.bootstrap_enabled', label: '从已有页面提炼观点' },
          { type: 'toggle', key: 'takes.auto_embed', label: '自动嵌入观点', def: true },
        ],
      },
    ],
  },

  // --------- 同步细项 ---------
  {
    id: 'sync_adv',
    title: '同步（细项）',
    sections: [
      {
        items: [
          { type: 'number', key: 'sync.bulk_max_txn_ms', label: '单事务最大时长', unit: 'ms' },
          { type: 'text', key: 'sync.holds', label: 'Git 保持策略', placeholder: 'fail' },
          { type: 'number', key: 'sync.hold_cap', label: '保持上限' },
          { type: 'number', key: 'sync.hold_escalate_count', label: '升级告警条数' },
          { type: 'number', key: 'sync.hold_escalate_pct', label: '升级告警百分比' },
          { type: 'toggle', key: 'sync.parser_regression', label: '解析器回归检测' },
          { type: 'toggle', key: 'sync.git_first_commit_dates', label: '使用 git 首次提交日期' },
          { type: 'text', key: 'orphans.exclude_prefixes', label: '孤立条目排除前缀' },
          { type: 'text', key: 'orphans.exclude_slugs', label: '孤立条目排除项' },
          { type: 'text', key: 'sources.default', label: '默认来源' },
        ],
      },
    ],
  },

  // --------- 夜间细项 ---------
  {
    id: 'dream_adv',
    title: '夜间（细项）',
    sections: [
      {
        title: '综合',
        items: [
          { type: 'text', key: 'dream.synthesize.session_corpus_dir', label: '会话语料目录' },
          { type: 'text', key: 'dream.synthesize.meeting_transcripts_dir', label: '会议记录目录' },
          { type: 'text', key: 'dream.synthesize.output_root', label: '输出根目录', placeholder: 'wiki' },
          { type: 'toggle', key: 'dream.synthesize.conversation_pages', label: '对话作为页面' },
          { type: 'toggle', key: 'dream.synthesize.link_manifest', label: '预检索链接清单' },
          { type: 'toggle', key: 'dream.synthesize.quote_verify', label: '引用核验' },
          { type: 'number', key: 'dream.synthesize.max_prompt_tokens', label: '提示词上限' },
          { type: 'number', key: 'dream.synthesize.max_chunks_per_transcript', label: '每份记录处理块数' },
          { type: 'number', key: 'dream.synthesize.max_turns', label: '子代理轮数', min: 1, max: 32 },
          { type: 'number', key: 'dream.synthesize.max_submissions_per_source_per_day', label: '单来源每日提交上限' },
        ],
      },
      {
        title: '分诊与提炼',
        items: [
          { type: 'number', key: 'dream.triage.rescue_floor', label: '救援下限' },
          { type: 'number', key: 'dream.triage.rescue_min_segments', label: '救援最少段数' },
          { type: 'text', key: 'dream.triage.rescue_content_types', label: '救援内容类型' },
          { type: 'number', key: 'dream.triage.max_chars', label: '分诊字符上限' },
          { type: 'number', key: 'dream.triage.max_tokens', label: '分诊 token 上限' },
          { type: 'number', key: 'dream.triage.max_ms', label: '分诊时间上限', unit: 'ms' },
          { type: 'number', key: 'dream.triage.concurrency', label: '分诊并发', min: 1, max: 16 },
          { type: 'number', key: 'dream.propose_takes.max_tokens', label: '观点输出上限', min: 256, max: 8192, step: 256 },
          { type: 'number', key: 'dream.propose_takes.retry_max_tokens', label: '观点重试上限' },
          { type: 'number', key: 'dream.patterns.min_evidence', label: '模式最少证据' },
        ],
      },
      {
        title: '知识原子与编年史',
        items: [
          { type: 'number', key: 'cycle.extract_atoms.budget_usd', label: '原子抽取预算', unit: 'USD' },
          { type: 'number', key: 'cycle.extract_atoms.max_input_chars', label: '单条输入字符上限' },
          { type: 'number', key: 'cycle.extract_atoms.max_output_tokens', label: '单条输出 token 上限' },
          { type: 'number', key: 'cycle.extract_atoms.pacing_ms', label: '间隔', unit: 'ms' },
          { type: 'number', key: 'chronicle.judge_max_tokens', label: '编年史判定上限' },
          { type: 'number', key: 'chronicle.job_budget_usd', label: '编年史预算', unit: 'USD' },
          { type: 'number', key: 'chronicle.auto_daily_limit', label: '每日自动上限' },
          { type: 'number', key: 'chronicle.auto_recent_days', label: '处理最近天数', unit: '天', min: 1, max: 90 },
          { type: 'number', key: 'chronicle.auto_settle_seconds', label: '自动结算等待', unit: '秒' },
        ],
      },
    ],
  },

  // --------- 其他细项 ---------
  {
    id: 'misc_adv',
    title: '其他',
    sections: [
      {
        title: '存储与结构',
        items: [
          { type: 'text', key: 'storage', label: '存储配置' },
          { type: 'info', key: 'schema_pack', label: '数据结构' },
          { type: 'text', key: 'chunk_strategy', label: '分块策略' },
          { type: 'toggle', key: 'link_resolution.cross_source', label: '跨来源链接' },
          { type: 'toggle', key: 'link_resolution.global_basename', label: '全局 basename 解析' },
          { type: 'toggle', key: 'cross_project_learnings', label: '跨项目学习' },
          { type: 'text', key: 'artifacts_sync_mode', label: '产物同步模式' },
        ],
      },
      {
        title: '评估与实验',
        items: [
          { type: 'toggle', key: 'eval.capture', label: '捕获评估数据' },
          { type: 'toggle', key: 'eval.scrub_pii', label: '评估数据脱敏', def: true },
          { type: 'text', key: 'eval', label: '评估配置' },
          { type: 'number', key: 'skillopt.reflect_max_tokens', label: '技能优化输出上限' },
          { type: 'toggle', key: 'skillopt.models_strict', label: '严格模型来源校验' },
          { type: 'toggle', key: 'integrations.memorable.enabled', label: 'memorable 集成' },
          { type: 'toggle', key: 'skillpack.nag_disabled', label: '关闭技能包提示' },
          { type: 'number', key: 'oauth.dcr_ttl_min_seconds', label: '令牌最短有效期', unit: '秒' },
          { type: 'number', key: 'oauth.dcr_ttl_max_seconds', label: '令牌最长有效期', unit: '秒' },
          { type: 'number', key: 'import.analyze_every_pages', label: '优化间隔页数' },
          { type: 'number', key: 'planner.first_read_budget_ms', label: '首次读取预算', unit: 'ms' },
          { type: 'select', key: 'migrate.graduation', label: '退出引擎毕业迁移',
            options: [ { value: 'true', label: '是' }, { value: 'false', label: '否' } ] },
        ],
      },
    ],
  },
];

export const PAGE_MAP: Record<string, Page> = Object.fromEntries(PAGES.map((p) => [p.id, p]));

// 系统默认值（gbrain 0.60.57 源码/文档中已知的默认值；未知的项不列出）。
// 用于在界面上标注「默认是多少」，只列确定知道的。
export const DEFAULTS: Record<string, string> = {
  'search.mcp_keyword_only': 'on',
  'facts.extraction_max_tokens': '4000',
  'facts.extraction_junk_filter': 'on',
  'facts.default_visibility': 'private',
  'facts.drain_max_jobs': '10',
  'memory.auto_writeback': 'off',
  'memory.auto_writeback_transient_ttl': '3d',
  'auto_link': 'on',
  'auto_chronicle': 'on',
  'auto_timeline': 'on',
  'loops.extraction_enabled': 'on',
  'conversation_parser.llm_fallback_enabled': 'on',
  'sync.bulk': 'on',
  'sync.write_through': 'on',
  'sync.holds': 'fail',
  'sync.git_first_commit_dates': 'off',
  'schema.type_warnings': 'on',
  'import.require_configured_root': 'on',
  'dream.synthesize.mode': 'oneshot',
  'dream.synthesize.inline_concurrency': '1',
  'dream.synthesize.max_turns': '16',
  'dream.synthesize.link_manifest': 'on',
  'dream.synthesize.quote_verify': 'on',
  'dream.breaker.max_dead_submissions': '3',
  'dream.propose_takes.max_tokens': '2048',
  'dream.propose_takes.retry_max_tokens': '4096',
  'cycle.propose_takes.enabled': 'on',
  'cycle.extract_atoms.max_input_chars': '50000',
  'cycle.extract_atoms.max_output_tokens': '4096',
  'cycle.extract_atoms.pacing_ms': '0',
  'chronicle.judge_max_tokens': '4000',
  'self_upgrade.mode': 'notify',
  'backup.check_enabled': 'on',
  'backup.check_interval_days': '30',
  'push.allow_unverified_remote': 'off',
  'mcp.strict_params': 'warn',
  'mcp.publish_advisor': 'off',
  'spend.posture': 'gated',
  'eval.scrub_pii': 'on',
  'skillopt.reflect_max_tokens': '32000',
  'oauth.dcr_ttl_min_seconds': '300',
  'takes.auto_embed': 'on',
  'takes.bootstrap_budget_usd': '5',
  'search_embedding_column': 'embedding',
  'azure_openai_use_entra': 'off',
};

// ============================================================================
// 搜索模式的「内置默认」。
// gbrain 的检索参数默认值随搜索模式（conservative/balanced/tokenmax）变化，
// 且只写在源码的 MODE_BUNDLES 中，不落到库。这里把三个模式的预设内置进来，
// 运行时按当前 search.mode 换算出每个 search.* 键的默认值，供界面标注。
// 数据来源：gbrain src/core/search/mode.ts MODE_BUNDLES / KNOB_CONFIG_KEY。
// ============================================================================

const RERANKER_MODEL = 'voyage:rerank-2.5';

// bundle 字段 → 配置键（对应源码 KNOB_CONFIG_KEY）
const KNOB_KEY: Record<string, string> = {
  cache_enabled: 'search.cache.enabled',
  cache_similarity_threshold: 'search.cache.similarity_threshold',
  cache_ttl_seconds: 'search.cache.ttl_seconds',
  intentWeighting: 'search.intentWeighting',
  keywordOrFallback: 'search.keywordOrFallback',
  tokenBudget: 'search.tokenBudget',
  expansion: 'search.expansion',
  expansion_variant_budget: 'search.expansion_variant_budget',
  searchLimit: 'search.searchLimit',
  reranker_enabled: 'search.reranker.enabled',
  reranker_model: 'search.reranker.model',
  reranker_top_n_in: 'search.reranker.top_n_in',
  reranker_top_n_out: 'search.reranker.top_n_out',
  reranker_timeout_ms: 'search.reranker.timeout_ms',
  floor_ratio: 'search.floor_ratio',
  title_boost: 'search.title_boost',
  evidence_cosine_floor: 'search.evidence_cosine_floor',
  cross_modal_both_text_weight: 'search.cross_modal.both_mode_text_weight',
  cross_modal_both_image_weight: 'search.cross_modal.both_mode_image_weight',
  image_query_text_refinement_weight: 'search.image_query.text_refinement_weight',
  image_query_image_refinement_weight: 'search.image_query.image_refinement_weight',
  unified_multimodal: 'search.unified_multimodal',
  unified_multimodal_only: 'search.unified_multimodal_only',
  cross_modal_llm_intent: 'search.cross_modal.llm_intent',
  graph_signals: 'search.graph_signals',
  contextual_retrieval: 'search.contextual_retrieval',
  contextual_retrieval_disabled: 'search.contextual_retrieval_disabled',
  autocut: 'search.autocut',
  autocut_jump: 'search.autocut_jump',
  autocut_min_top: 'search.autocut_min_top',
  autocut_min_keep: 'search.autocut_min_keep',
  relationalRetrieval: 'search.relational_retrieval',
  relational_retrieval_depth: 'search.relational_retrieval_depth',
  relational_rerank_pin: 'search.relational_rerank_pin',
  keyword_arm_confidence_floor: 'search.keyword_arm_confidence_floor',
  metadata_boost_gate: 'search.metadata_boost_gate',
};

type Bundle = Record<string, unknown>;

const COMMON: Bundle = {
  cache_enabled: true,
  cache_similarity_threshold: 0.92,
  cache_ttl_seconds: 3600,
  intentWeighting: true,
  keywordOrFallback: true,
  expansion_variant_budget: null,
  reranker_model: RERANKER_MODEL,
  reranker_top_n_out: null,
  reranker_timeout_ms: 5000,
  floor_ratio: null,
  title_boost: 1.25,
  evidence_cosine_floor: 0.8,
  cross_modal_both_text_weight: 0.6,
  cross_modal_both_image_weight: 0.4,
  image_query_text_refinement_weight: 0.4,
  image_query_image_refinement_weight: 0.6,
  unified_multimodal: false,
  unified_multimodal_only: false,
  cross_modal_llm_intent: false,
  contextual_retrieval_disabled: false,
  autocut: false,
  relational_retrieval_depth: 2,
  relational_rerank_pin: 3,
  autocut_jump: 0.2,
  autocut_min_top: 0.35,
  autocut_min_keep: 1,
  keyword_arm_confidence_floor: null,
  metadata_boost_gate: 'lexical',
};

export const SEARCH_BUNDLES: Record<string, Bundle> = {
  conservative: {
    ...COMMON,
    tokenBudget: 4000,
    expansion: false,
    searchLimit: 10,
    reranker_enabled: false,
    reranker_top_n_in: 30,
    graph_signals: false,
    contextual_retrieval: 'none',
    relationalRetrieval: false,
  },
  balanced: {
    ...COMMON,
    tokenBudget: 12000,
    expansion: false,
    searchLimit: 25,
    reranker_enabled: true,
    reranker_top_n_in: 25,
    graph_signals: true,
    contextual_retrieval: 'title',
    relationalRetrieval: true,
  },
  tokenmax: {
    ...COMMON,
    tokenBudget: null,
    expansion: true,
    searchLimit: 50,
    reranker_enabled: true,
    reranker_top_n_in: 50,
    graph_signals: true,
    contextual_retrieval: 'per_chunk_synopsis',
    relationalRetrieval: true,
  },
};

export function searchDefaults(mode: string): Record<string, string> {
  const b = SEARCH_BUNDLES[mode] || SEARCH_BUNDLES.balanced;
  const out: Record<string, string> = {};
  for (const [field, key] of Object.entries(KNOB_KEY)) {
    let v = b[field];
    if (v === null || v === undefined) continue;
    if (key === 'search.contextual_retrieval') v = v !== 'none';
    out[key] = typeof v === 'boolean' ? String(v) : String(v);
  }
  return out;
}
