import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);

// HyperCLOVA X (CLOVA Studio) settings.
// Keep the API key on the server; never place it in the HTML/frontend.
const CLOVA_STUDIO_API_KEY = process.env.CLOVA_STUDIO_API_KEY || process.env.HCX_API_KEY || '';
const CLOVA_MODEL = process.env.CLOVA_STUDIO_MODEL || 'HCX-005';
const CLOVA_API_BASE = (process.env.CLOVA_STUDIO_API_BASE || 'https://clovastudio.stream.ntruss.com').replace(/\/$/, '');
const CLOVA_API_URL = `${CLOVA_API_BASE}/v3/chat-completions/${encodeURIComponent(CLOVA_MODEL)}`;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '48kb', strict: true }));
app.use('/api/', rateLimit({ windowMs: 10 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false }));

app.get('/api/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    configured: Boolean(CLOVA_STUDIO_API_KEY),
    provider: 'hyperclova-x',
    model: CLOVA_MODEL,
    needsApiKey: !CLOVA_STUDIO_API_KEY
  });
});

function validText(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 12000;
}

function getAnswer(payload) {
  const answer = payload?.result?.message?.content;
  if (typeof answer === 'string' && answer.trim()) return answer.trim();
  const compatibleAnswer = payload?.choices?.[0]?.message?.content;
  if (typeof compatibleAnswer === 'string' && compatibleAnswer.trim()) return compatibleAnswer.trim();
  return '';
}

app.post('/api/ai', async (req, res) => {
  res.set('Cache-Control', 'no-store');

  if (!CLOVA_STUDIO_API_KEY) {
    return res.status(503).json({
      code: 'hyperclova_not_configured',
      error: 'HyperCLOVA X API 키가 서버에 설정되지 않았어요. .env에 CLOVA_STUDIO_API_KEY를 설정해 주세요.'
    });
  }

  const incomingMessages = Array.isArray(req.body?.messages) ? req.body.messages : null;
  let conversationMessages = [];

  if (incomingMessages) {
    conversationMessages = incomingMessages
      .filter((item) => item && (item.role === 'user' || item.role === 'assistant') && validText(item.content))
      .slice(-10)
      .map((item) => ({ role: item.role, content: item.content.trim().slice(0, 6000) }));
  } else if (validText(req.body?.text)) {
    conversationMessages = [{ role: 'user', content: req.body.text.trim() }];
  }

  if (!conversationMessages.length || !conversationMessages.some((item) => item.role === 'user')) {
    return res.status(400).json({ code: 'invalid_request', error: '질문이 비어 있거나 너무 길어요.' });
  }

  const requestId = randomUUID();
  const messages = [
    {
      role: 'system',
      content: '너는 한국어로 대화하는 친근하고 똑똑한 AI 어시스턴트 캐릭터야. 사용자의 질문 의도를 먼저 파악하고, 자연스럽고 정확하게 답해. 이전 대화 맥락을 이어서 답변해. 모르는 내용은 아는 척하지 말고 모른다고 말해. 답변은 읽기 쉽게 작성하고 불필요하게 장황하지 않게 해.'
    },
    ...conversationMessages
  ];

  const requestBody = {
    messages,
    topP: 0.8,
    topK: 0,
    maxTokens: 1024,
    temperature: 0.7,
    repetitionPenalty: 1.1
  };

  try {
    const upstream = await fetch(CLOVA_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${CLOVA_STUDIO_API_KEY}`,
        'X-NCP-CLOVASTUDIO-REQUEST-ID': requestId,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(60000)
    });

    const raw = await upstream.text();
    let payload;
    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      payload = { rawMessage: raw };
    }

    if (!upstream.ok) {
      // Keep provider diagnostics in the server console; do not expose secrets to the browser.
      console.error('[hyperclova-x] upstream error', upstream.status, payload?.status || payload?.error || payload?.rawMessage || 'no response body');
      return res.status(502).json({
        code: 'hyperclova_upstream_error',
        error: 'HyperCLOVA X 응답에 실패했어요. 서버 콘솔의 [hyperclova-x] 로그를 확인해 주세요.',
        upstreamStatus: upstream.status
      });
    }

    const answer = getAnswer(payload);
    if (!answer) {
      console.error('[hyperclova-x] empty answer', payload?.status || 'missing result.message.content');
      return res.status(502).json({ code: 'empty_ai_response', error: 'AI 답변이 비어 있어요. 서버 콘솔의 [hyperclova-x] 로그를 확인해 주세요.' });
    }

    return res.json({ text: answer, requestId, model: CLOVA_MODEL });
  } catch (error) {
    console.error('[hyperclova-x] request failed', error?.name || 'unknown_error', error?.message || '');
    return res.status(502).json({ code: 'hyperclova_request_failed', error: 'HyperCLOVA X에 연결할 수 없어요. 서버 네트워크와 API 설정을 확인해 주세요.' });
  }
});

app.use(express.static(path.join(__dirname, 'public'), { etag: true, maxAge: '1h' }));
app.get('*path', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.listen(PORT, () => console.log(`뭐라는 거야? HyperCLOVA X server listening on http://localhost:${PORT}`));
