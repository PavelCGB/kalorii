import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { DeviceQuota } from './cloudflare/worker.js';

const request = (body) => new Request('https://worker.example/', {
  method: 'POST',
  body: JSON.stringify({ id: 'test-device', prompt: 'Ответь одним JSON.', ...body }),
});

function fixture(output = { choices: [{ message: { content: '{"items":[]}' } }] }) {
  const calls = [];
  const env = {
    NETWORK_LIMIT: { limit: async () => ({ success: true }) },
    DEVICE_QUOTA: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
    AI: { async run(model, payload) { calls.push({ model, payload }); return output; } },
  };
  return { calls, env };
}

test('фото передаётся Gemma как изображение, запросы старых версий работают без task', async () => {
  const { calls, env } = fixture();
  const result = await worker.fetch(request({ image: 'AA==' }), env);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { items: [] });
  assert.equal(calls[0].model, '@cf/google/gemma-4-26b-a4b-it');
  const payload = calls[0].payload;
  assert.equal(payload.messages[1].content[1].image_url.url, 'data:image/jpeg;base64,AA==');
  assert.equal(payload.chat_template_kwargs.enable_thinking, false);
});

test('три части плана используют лимиты длиннее обычного запроса', async () => {
  const { calls, env } = fixture({ choices: [{ message: { content: '```json\n{}\n```' } }] });
  for (const task of ['menu', 'shop', 'recipes']) {
    const result = await worker.fetch(request({ task }), env);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {});
  }
  assert.ok(calls.every(({ payload }) => payload.max_completion_tokens > 1000));
});

test('обрезанный ответ модели и выключенный лимитер обрабатываются без утечки ответа', async () => {
  const { calls, env } = fixture({ choices: [{ finish_reason: 'length', message: { content: 'partial' } }] });
  const truncated = await worker.fetch(request({ task: 'menu' }), env);
  assert.equal(truncated.status, 502);
  assert.doesNotMatch(JSON.stringify(await truncated.json()), /partial/);

  env.NETWORK_LIMIT.limit = async () => ({ success: false });
  const limited = await worker.fetch(request({}), env);
  assert.equal(limited.status, 429);
  assert.equal(calls.length, 1);
});

test('слишком большое фото отклоняется до вызова модели', async () => {
  const { calls, env } = fixture();
  const result = await worker.fetch(request({ image: 'A'.repeat(2 * 1024 * 1024) }), env);
  assert.equal(result.status, 413);
  assert.equal(calls.length, 0);
});

test('при ошибке квоты Cloudflare приложение получает понятный статус', async () => {
  const { env } = fixture();
  env.AI.run = async () => { throw new Error('3036 account quota exhausted'); };
  const result = await worker.fetch(request({}), env);
  assert.equal(result.status, 429);
  assert.match((await result.json()).error, /лимит/);
});

test('суточный лимит сбрасывается по UTC и останавливает запросы до запуска модели', async () => {
  let saved = { day: '2000-01-01', used: 20 };
  const storage = {
    async transaction(fn) {
      return fn({
        get: async () => saved,
        put: async (_, data) => { saved = data; },
      });
    },
  };
  const quota = new DeviceQuota({ storage });
  const { calls, env } = fixture();
  env.DEVICE_QUOTA.getByName = () => quota;
  for (let i = 0; i < 20; i++) assert.equal((await worker.fetch(request({}), env)).status, 200);
  assert.equal((await worker.fetch(request({}), env)).status, 429);
  assert.equal(calls.length, 20);
});
