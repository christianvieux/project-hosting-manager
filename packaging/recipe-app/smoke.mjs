import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { forward } from 'phm-routing';

const domain = '127.0.0.1:8080';
const origin = `http://${domain}`;
const formHeaders = { 'content-type': 'application/x-www-form-urlencoded', origin };
const fixture = {
  title: 'Disposable PHM soup',
  category: 'Lunch',
  description: 'Made for a local integration test',
  instructions: 'Add water, heat and serve.',
  ingredientsJson: '["water", "salt"]',
  cook_time: '10',
  image: '',
};

async function visit(path, expected, options = {}) {
  const url = new URL(path, origin);
  const response = await forward({
    requestContext: { domainName: domain, http: { method: options.method ?? 'GET' } },
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers: {
      ...options.headers,
      ...(options.form ? formHeaders : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    body: options.form ? new URLSearchParams(options.form).toString() : options.body,
  }, '127.0.0.1', 8080);
  assert.equal(response.statusCode, expected,
    `${options.method ?? 'GET'} ${url.pathname} returned ${response.statusCode}, expected ${expected}`);
  return { ...response, text: Buffer.from(response.body, response.isBase64Encoded ? 'base64' : 'utf8').toString() };
}

async function register(username) {
  const password = randomBytes(16).toString('hex');
  const result = await visit('/app/auth/signup', 303, {
    method: 'POST', form: { username, password, confirmPassword: password },
  });
  const setCookie = result.cookies?.[0] ?? '';
  assert.ok(setCookie.startsWith('phm.recipe.sid='), 'signup issued a session');
  assert.ok(/Path=\/app;.*HttpOnly;.*SameSite=Lax/.test(setCookie), 'session cookie is scoped to the app');
  assert.equal(result.headers.location, '/app/');
  return { cookie: setCookie.split(';')[0], username, password };
}

async function create() {
  assert.equal((await visit('/app', 303)).headers.location, '/app/home');
  const home = await visit('/app/home', 200);
  assert.match(home.text, /href="\/app\/recipes"/);
  assert.match(home.text, /href="\/app\/css\/site.css"/);
  assert.match(home.headers['content-security-policy'], /form-action 'self'/);
  assert.match((await visit('/app/css/site.css', 200)).text, /Bootstrap/);
  assert.match((await visit('/app/css/recipes-page.css', 200)).text, /width: max-content/);
  await visit('/app/js/bootstrap.bundle.min.js', 200);
  await visit('/app/auth/login', 200);
  await visit('/app/auth/signup', 200);
  await visit('/app/no-such-page', 404);
  await visit('/app/recipes/000000000000000000000000', 404);
  await visit('/__phm/status', 404);
  await visit('/app/recipes', 403, {
    method: 'POST', headers: { ...formHeaders, origin: 'https://example.invalid' }, body: 'title=test',
  });
  await visit('/app/recipes', 413, { method: 'POST', headers: formHeaders, body: 'x'.repeat(1024 * 1024 + 1) });
  await visit('/app/recipes', 413, { method: 'POST', headers: formHeaders, body: 'x'.repeat(33 * 1024) });
  assert.equal((await visit('/app/recipes/new', 303)).headers.location, '/app/auth/login');

  const owner = await register('phm-test-owner');
  const second = await register('phm-test-reader');
  const form = await visit('/app/recipes/new', 200, { cookie: owner.cookie });
  assert.match(form.text, /action="\/app\/recipes"/);
  assert.match(form.text, /script nonce="/);
  await visit('/app/recipes', 400, { method: 'POST', cookie: owner.cookie, form: { ...fixture, title: '' } });
  await visit('/app/recipes/', 404, { method: 'POST', cookie: owner.cookie, form: fixture });
  const created = await visit('/app/recipes', 303, { method: 'POST', cookie: owner.cookie, form: fixture });
  const location = created.headers.location;
  assert.match(location, /^\/app\/recipes\/[a-f0-9]{24}$/);
  assert.match((await visit(location, 200)).text, /Disposable PHM soup/);
  const recipes = await visit('/app/recipes?search=PHM&category=Lunch', 200);
  assert.match(recipes.text, /Disposable PHM soup/);
  assert.match(recipes.text, /href="\/app\/css\/recipes-page.css"/);
  for (let index = 0; index < 10; index++) {
    await visit('/app/recipes', 303, {
      method: 'POST', cookie: owner.cookie, form: { ...fixture, title: `Disposable PHM dish ${index + 1}` },
    });
  }
  const firstPage = await visit('/app/recipes?search=PHM&category=Lunch', 200);
  const nextLink = firstPage.text.match(/href="([^"]+)" aria-label="Next"/)?.[1];
  assert.equal(nextLink, '/app/recipes?page=2&amp;search=PHM&amp;category=Lunch');
  assert.match((await visit(nextLink.replaceAll('&amp;', '&'), 200)).text, /Disposable PHM soup/);
  await visit(`${location}/edit`, 403, { cookie: second.cookie });
  await visit(`${location}?_method=DELETE`, 403, { method: 'POST', cookie: second.cookie, form: { _method: 'DELETE' } });

  await visit(`${location}/edit`, 200, { cookie: owner.cookie });
  await visit(`${location}?_method=PUT`, 303, {
    method: 'POST', cookie: owner.cookie, form: { ...fixture, title: 'Updated PHM soup' },
  });
  await visit(`${location}/likes/like`, 303, { method: 'POST', cookie: second.cookie, form: { value: 'like' } });
  await visit(`${location}/comments/new`, 303, {
    method: 'POST', cookie: second.cookie, form: { comment: 'Disposable review.' },
  });
  const detail = await visit(location, 200, { cookie: second.cookie });
  assert.match(detail.text, /Disposable review/);
  assert.match(detail.text, /likes\/unlike/);
  await visit(`${location}/likes/unlike`, 303, { method: 'POST', cookie: second.cookie, form: { value: 'unlike' } });
  assert.doesNotMatch((await visit(location, 200, { cookie: second.cookie })).text, /likes\/unlike/);
  return { location, owner };
}

async function restart({ location, owner }) {
  const detail = await visit(location, 200, { cookie: owner.cookie });
  assert.match(detail.text, /Updated PHM soup/);
  assert.match(detail.text, /Disposable review/);
  assert.match(detail.text, /Sign out|Logout|Log out/i);
  await visit(`${location}/edit`, 200, { cookie: owner.cookie });
  await visit('/app/auth/logout', 303, { method: 'POST', cookie: owner.cookie, form: { value: 'logout' } });
  await visit(`${location}/edit`, 303, { cookie: owner.cookie });
  const login = await visit('/app/auth/login', 303, {
    method: 'POST', form: { username: owner.username, password: owner.password },
  });
  const cookie = login.cookies?.[0]?.split(';')[0];
  assert.ok(cookie && cookie !== owner.cookie, 'login issues a different session');
  await visit(`${location}?_method=DELETE`, 303, { method: 'POST', cookie, form: { _method: 'DELETE' } });
  await visit(location, 404);
}
