const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { withServer } = require('./support/harness');

const GUILD = '800000000000000001';
const PLAYER = '900000000000000003';

/** A stand-in for Discord's API that records each request and its JSON body. */
async function discordStub(status = 201) {
  const calls = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      calls.push({ method: request.method, path: request.url, auth: request.headers.authorization, body: body ? JSON.parse(body) : null });
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(status >= 400 ? JSON.stringify({ code: 40007 }) : status === 204 ? undefined : '{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { calls, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}
async function withDiscord({ status, env = {}, change }, work) {
  const discord = await discordStub(status);
  try {
    await withServer({ change, env: { DISCORD_BOT_TOKEN: 'test-bot', DISCORD_GUILD_ID: GUILD, DISCORD_API_BASE_URL: discord.url, TEST_DISCORD_SCOPE: 'identify guilds.join', ...env } }, (server) => work(server, discord));
  } finally { await discord.close(); }
}
async function logIn(server) {
  const start = await server.call('/auth/discord');
  const jar = start.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
  const authorize = new URL(start.headers.get('location'));
  const done = await server.call(`/auth/discord/callback?code=x&state=${authorize.searchParams.get('state')}`, { headers: { Cookie: jar } });
  return { scope: authorize.searchParams.get('scope'), done };
}
async function until(check, what) {
  for (let i = 0; i < 100; i += 1) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.fail(`timed out waiting for ${what}`);
}
const joins = (discord) => discord.calls.filter((call) => call.path === `/guilds/${GUILD}/members/${PLAYER}`);

test('logging in asks to join the server and puts the player in it', () => withDiscord({ status: 201 }, async (server, discord) => {
  const { scope, done } = await logIn(server);
  assert.equal(scope, 'identify guilds.join');
  assert.equal(done.status, 302);
  assert.ok(done.headers.getSetCookie().some((cookie) => cookie.startsWith('dw_session=')));
  await until(() => joins(discord).length, 'the join request');
  assert.deepEqual(joins(discord).map((call) => [call.method, call.auth, call.body]), [['PUT', 'Bot test-bot', { access_token: 'test' }]]);
}));

test('a failed join never blocks the login', () => withDiscord({ status: 403 }, async (server, discord) => {
  const { done } = await logIn(server);
  assert.ok(done.headers.getSetCookie().some((cookie) => cookie.startsWith('dw_session=')));
  assert.equal(new URL(done.headers.get('location'), 'http://x').searchParams.get('error'), null);
  await until(() => joins(discord).length, 'the join attempt');
}));

test('players banned on the site are not added to the server', () => withDiscord({ status: 201, change: (db) => {
  const player = db.users.find((item) => item.discord_id === PLAYER);
  db.bans = [...(db.bans || []), { id: 'b1', user_id: player.id, reason: 'test', created_at: new Date().toISOString(), expires_at: null, revoked_at: null }];
} }, async (server, discord) => {
  const { done } = await logIn(server);
  assert.match(done.headers.get('location'), /account_banned/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(joins(discord).length, 0);
}));

test('DISCORD_AUTO_JOIN=false asks only for identify and adds no one', () => withDiscord({ status: 201, env: { DISCORD_AUTO_JOIN: 'false' } }, async (server, discord) => {
  const { scope } = await logIn(server);
  assert.equal(scope, 'identify');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(joins(discord).length, 0);
}));

test('without a bot configured the login asks only for identify', () => withServer({}, async (server) => {
  assert.equal((await logIn(server)).scope, 'identify');
}));
