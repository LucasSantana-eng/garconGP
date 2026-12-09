const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
const extract = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));

function orderEnvironment({ responses, refreshedState, pending = null }) {
  const events = [];
  const errors = [];
  const storage = new Map();
  const context = {
    events, errors, console,
    S: { _tableOrderVersion: 1, _revision: 10, orders: [], menu: { version: 1 } },
    cart: [{ name: 'Pizza' }], cartMesa: 3, cartMenuSig: '{"version":1}',
    svcOn: true, user: { id: 1, pin: '1234' }, pendingOrder: pending, PENDING_KEY: 'pending',
    window: { crypto: { getRandomValues: bytes => bytes, randomUUID: () => 'request-id' } },
    localStorage: {
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    },
    sb: { rpc: async (_name, params) => { events.push(['rpc', params.p_revision]); return responses.shift(); } },
    loadState: async () => {
      events.push(['load']);
      if (refreshedState) context.S = refreshedState;
    },
    pingPdv: http => { events.push(['ping', http]); },
    run: async fn => { try { return await fn(); } catch (error) { errors.push(error.message); } },
    mesaOrdersIn: state => state.orders,
    menuSignature: menu => JSON.stringify(menu),
    clone: value => JSON.parse(JSON.stringify(value)),
    UserErr: class UserErr extends Error {},
    persistCart() {}, toast() {}, go() {}
  };
  vm.createContext(context);
  vm.runInContext(extract('async function sendOrder()', '/* ===================== EVENTOS'), context);
  return { context, events, errors, storage };
}

test('mantém a revisão devolvida pelo banco após alterações locais', async () => {
  const updated = { _revision: 11, orders: [], menu: {} };
  const context = {
    mutating: false, S: null, rev: null,
    sb: { from: () => ({
      select() { return this; }, eq() { return this; },
      single: async () => ({ data: { data: { _revision: 10 }, updated_at: 'before' } }),
      update() { return this; },
      then(resolve) { resolve({ data: [{ data: updated, updated_at: 'after' }] }); }
    }) },
    minimal: value => value, readable: value => value, setOnline() {}, pingPdv() {}, render() {},
    UserErr: class UserErr extends Error {}
  };
  vm.createContext(context);
  vm.runInContext(extract('async function mutate(fn)', 'function applyRemote('), context);
  await context.mutate(() => true);
  assert.equal(context.S._revision, 11);
  assert.equal(context.rev, 'after');
});

test('envia antes de consultar novamente e avisa o caixa antes de atualizar a tela', async () => {
  const env = orderEnvironment({ responses: [{ data: { id: 7 }, error: null }] });
  await env.context.sendOrder();
  assert.deepEqual(env.events, [['rpc', 10], ['ping', true], ['load']]);
  assert.equal(env.storage.size, 0);
});

test('atualiza o estado e tenta uma vez após conflito de revisão', async () => {
  const env = orderEnvironment({
    responses: [{ error: { code: '40001', message: 'Revisão alterada' } }, { data: { id: 7 }, error: null }],
    refreshedState: { _tableOrderVersion: 1, _revision: 11, orders: [], menu: { version: 1 } }
  });
  await env.context.sendOrder();
  assert.deepEqual(env.events, [['rpc', 10], ['load'], ['rpc', 11], ['ping', true], ['load']]);
  assert.deepEqual(env.errors, []);
});

test('não reenvia se o cardápio ou a conta mudar durante o conflito', async () => {
  for (const refreshedState of [
    { _tableOrderVersion: 1, _revision: 11, orders: [], menu: { version: 2 } },
    { _tableOrderVersion: 1, _revision: 11, orders: [{ closeRequestedAt: 1 }], menu: { version: 1 } }
  ]) {
    const env = orderEnvironment({ responses: [{ error: { code: '40001' } }], refreshedState });
    await env.context.sendOrder();
    assert.deepEqual(env.events, [['rpc', 10], ['load']]);
    assert.equal(env.errors.length, 1);
    assert.equal(env.storage.size, 0);
  }
});

test('erro de rede mantém identificador pendente sem enviar aviso de impressão', async () => {
  const env = orderEnvironment({ responses: [{ error: { message: 'Rede' } }] });
  await env.context.sendOrder();
  assert.deepEqual(env.events, [['rpc', 10]]);
  assert.equal(JSON.parse(env.storage.get('pending')).params.p_request_id, 'request-id');
  assert.match(env.errors[0], /sem confirmação/);
});

test('não repete indefinidamente quando a revisão continua mudando', async () => {
  const env = orderEnvironment({
    responses: [{ error: { code: '40001' } }, { error: { code: '40001', message: 'Revisão alterada' } }],
    refreshedState: { _tableOrderVersion: 1, _revision: 11, orders: [], menu: { version: 1 } }
  });
  await env.context.sendOrder();
  assert.deepEqual(env.events, [['rpc', 10], ['load'], ['rpc', 11], ['load']]);
  assert.match(env.errors[0], /Revisão alterada/);
});

test('usa aviso HTTP quando o canal não está pronto ou não confirma o envio', async () => {
  for (const channel of [null, { send: async () => 'error' }]) {
    const requests = [];
    const context = {
      presenceCh: channel, presenceReady: !!channel, SB_URL: 'https://example.test', SB_KEY: 'public',
      fetch: async (url, options) => { requests.push([url, JSON.parse(options.body)]); return { ok: true }; },
      console: { warn() {} }
    };
    vm.createContext(context);
    vm.runInContext(extract('async function pingPdv(', 'const warmBridge'), context);
    await context.pingPdv(true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0][0], 'https://example.test/realtime/v1/api/broadcast');
    assert.equal(requests[0][1].messages[0].event, 'table-order-committed');
  }
});

test('não envia aviso HTTP adicional quando o canal confirma o envio', async () => {
  const context = {
    presenceCh: { send: async () => 'ok' }, presenceReady: true,
    fetch: () => { throw new Error('HTTP inesperado'); }, console
  };
  vm.createContext(context);
  vm.runInContext(extract('async function pingPdv(', 'const warmBridge'), context);
  await context.pingPdv(true);
});
