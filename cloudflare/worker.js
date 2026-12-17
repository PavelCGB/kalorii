// Общий сервер для распознавания фото и составления плана.
const MODEL = '@cf/google/gemma-4-26b-a4b-it';
const DAILY_LIMIT = 20;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const OUTPUT_TOKENS = { lookup: 1000, menu: 4400, shop: 2800, recipes: 7600 };
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'content-type': 'application/json; charset=utf-8',
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: cors });

async function readRequest(req) {
  const reader = req.body?.getReader();
  if (!reader) throw new SyntaxError('missing body');
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new RangeError('request too large');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

// Счётчик хранится отдельно для каждого устройства. Транзакция учитывает
// параллельные запросы до запуска модели, в том числе если ответ не получен.
export class DeviceQuota {
  constructor(ctx) {
    this.storage = ctx.storage;
  }

  async fetch() {
    const day = new Date().toISOString().slice(0, 10);
    const allowed = await this.storage.transaction(async (txn) => {
      const previous = await txn.get('usage');
      const used = previous?.day === day ? previous.used : 0;
      if (used >= DAILY_LIMIT) return false;
      await txn.put('usage', { day, used: used + 1 });
      return true;
    });
    return new Response(null, { status: allowed ? 204 : 429 });
  }
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json({ error: 'Только POST.' }, 405);

    let body;
    try {
      body = await readRequest(req);
    } catch (e) {
      return e instanceof RangeError
        ? json({ error: 'Фото слишком большое. Попробуй сделать снимок меньшего размера.' }, 413)
        : json({ error: 'Некорректный запрос.' }, 400);
    }
    const { image, mediaType = 'image/jpeg', prompt = '', system = '', id = '', task = 'lookup' } = body || {};
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
      return json({ error: 'Некорректный идентификатор устройства.' }, 400);
    }
    if (typeof task !== 'string' || !Object.hasOwn(OUTPUT_TOKENS, task)) {
      return json({ error: 'Неизвестный тип запроса.' }, 400);
    }
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 20000 ||
        typeof system !== 'string' || system.length > 5000) {
      return json({ error: 'Проверь текст запроса. Для плана сократи пожелания или названия блюд.' }, 400);
    }
    if (image !== undefined && (task !== 'lookup' || typeof image !== 'string' ||
        !IMAGE_TYPES.has(mediaType) || !/^[a-zA-Z0-9+/]+={0,2}$/.test(image) || image.length % 4 !== 0)) {
      return json({ error: 'Не удалось прочитать изображение. Выбери другое фото.' }, 400);
    }

    let result;
    try {
      const ip = req.headers.get('CF-Connecting-IP');
      const { success } = await env.NETWORK_LIMIT.limit({ key: ip || id });
      if (!success) return json({ error: 'Слишком много запросов. Попробуй через минуту.' }, 429);

      const quota = await env.DEVICE_QUOTA.getByName(id).fetch('https://quota.internal/');
      if (quota.status === 429) return json({ error: 'Дневной лимит ИИ для устройства исчерпан.' }, 429);
      if (!quota.ok) return json({ error: 'Сервер ИИ временно недоступен. Попробуй позже.' }, 503);

      const content = image ? [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mediaType};base64,${image}` } },
      ] : prompt;
      result = await env.AI.run(MODEL, {
        messages: [
          { role: 'system', content: `${system}\nОтветь одним JSON-объектом.`.trim() },
          { role: 'user', content },
        ],
        chat_template_kwargs: { enable_thinking: false },
        max_completion_tokens: OUTPUT_TOKENS[task],
        temperature: 0.3,
      });
    } catch (e) {
      const message = String(e?.message || e);
      if (e?.status === 429 || /429|3036|3040|quota|rate limit|capacity|neuron/i.test(message)) {
        return json({ error: 'Общий сервис ИИ достиг лимита или перегружен. Попробуй позже.' }, 429);
      }
      return json({ error: 'ИИ временно недоступен. Попробуй позже.' }, 502);
    }

    const choice = result?.choices?.[0] ?? result?.result?.choices?.[0];
    if (choice?.finish_reason === 'length') {
      return json({ error: 'Ответ ИИ получился слишком длинным. Сократи запрос или попробуй ещё раз.' }, 502);
    }
    const text = choice?.message?.content ?? result?.response ?? result?.result?.response ??
      (typeof result === 'string' ? result : null);
    try {
      const decoded = typeof text === 'string'
        ? JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
        : text;
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
        return json(decoded);
      }
    } catch {
      // Приложение сохранит предыдущие данные, если модель вернула неполный JSON.
    }
    return json({ error: 'ИИ вернул неполный ответ. Попробуй ещё раз.' }, 502);
  },
};
