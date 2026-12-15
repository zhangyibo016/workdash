import { NextResponse } from 'next/server';
import { slotModel, slotRef } from '@/lib/control/runtimeModels';
import { resolveRuntimeTarget } from '@/lib/control/runtimeTarget';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POST /api/ft/playground {messages, model:'fine-tuned'|'reference'}
 * fine-tuned → ft-serve 容器（本机推理，不占网关）；reference → school 网关 flash（对照组）。
 * 网关 key 并发上限=1：429/concurrency_limit_exceeded 时退避重试（3/6/9/12s 共 5 次）。
 */
export async function POST(request) {
  try {
    const body = await request.json();
    const messages = Array.isArray(body.messages) ? body.messages.slice(-6) : [];
    if (!messages.length) return NextResponse.json({ error: 'messages required' }, { status: 400 });
    const which = body.model === 'reference' ? 'reference' : 'fine-tuned';

    let data;
    if (which === 'reference') {
      // 网关：控制台「微调实验室·评审」槽位优先（变量给出地址+密钥+模型），
      // 没配再退回 FT_LLM_VARIABLE 指定的变量与 env；每次请求解析，改控制台立即生效。
      const slot = slotRef('ft_judge');
      const target = (slot?.baseUrl ? slot : null) || resolveRuntimeTarget(process.env.FT_LLM_VARIABLE || 'school');
      const base = (target?.baseUrl || process.env.MEETING_LLM_BASE_URL || 'https://api.example.com/v1').replace(/\/+$/, '');
      const apiKey = target?.apiKey || process.env.MEETING_LLM_API_KEY || '';
      let model = slotModel('ft_judge', process.env.FT_JUDGE_MODEL || 'deepseek-v4.1-flash');
      let lastErr = '';
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        try {
          const res = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: 800, reasoning_effort: 'none' }),
            signal: AbortSignal.timeout(90_000),
          });
          const text = await res.text();
          if (res.ok) { data = JSON.parse(text); break; }
          lastErr = text.slice(0, 200);
          // 模型被网关下架：从 /v1/models 自动发现可用 chat 模型
          if (res.status === 403 && text.includes('unknown_model_denied')) {
            try {
              const lr = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10_000) });
              const ids = ((await lr.json()).data || []).map((m) => m.id).filter((id) => !/embedding|rerank/i.test(id));
              const alt = ids.find((id) => /(flash|glm|deepseek|qwen)/i.test(id)) || ids[0];
              if (alt && alt !== model) { model = alt; continue; }
            } catch { /* 发现失败走正常重试 */ }
          }
          const busy = res.status === 429 || /concurrency_limit_exceeded|too many requests/i.test(text);
          if (!busy) {
            return NextResponse.json({ error: `参考模型请求失败（HTTP ${res.status}）：${lastErr}`, which }, { status: 502 });
          }
        } catch (e) {
          lastErr = String(e.message);
        }
        if (attempt === 5) {
          return NextResponse.json({
            error: '网关并发已满：这个 API key 同一时刻只允许 1 个请求，正被其它会话（如当前 Agent 对话、训练流水线的质检/评测）占用，已退避重试 5 次仍失败。稍等片刻再问，或先只问「微调模型」侧（本机推理不占网关）。',
            which,
          }, { status: 429 });
        }
        await sleep(3000 * attempt);
      }
    } else {
      const res = await fetch(`${process.env.FT_SERVE_URL || 'http://ft-serve:3010'}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fine-tuned', messages, temperature: 0.7, max_tokens: 400 }),
        signal: AbortSignal.timeout(180_000), // CPU 推理慢，超时放宽
      });
      const text = await res.text();
      if (!res.ok) {
        return NextResponse.json({ error: `微调模型推理失败：${text.slice(0, 200)}（若显示连接错误，请先在模型仓库「上线服务」一个模型）`, which }, { status: 502 });
      }
      data = JSON.parse(text);
    }
    return NextResponse.json({ which, reply: data.choices?.[0]?.message?.content || '', usage: data.usage });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500 });
  }
}
