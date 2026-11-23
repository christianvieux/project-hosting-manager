const { randomBytes } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const mongoose = require('mongoose');
const User = require('./models/User.js');

const prefix = '/app';
const port = 8080;
const recipeId = '[a-fA-F0-9]{24}';
const recipePath = new RegExp(`^/recipes/${recipeId}$`);
const commentPath = new RegExp(`^/recipes/${recipeId}/comments/${recipeId}$`);
const writePath = new RegExp(
  `^/(?:auth/(?:signup|login|logout)|recipes(?:/${recipeId}(?:/likes/(?:like|unlike)|/comments/(?:new|${recipeId}))?)?)$`,
);

async function configuration() {
  const { publicOrigin, mongoUri, sessionSecret } = JSON.parse(await readFile('/run/phm/recipe.json', 'utf8'));
  const origin = new URL(publicOrigin);
  const secure = origin.protocol === 'https:';
  const loopback = origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname);
  if (publicOrigin !== origin.origin || (!secure && !loopback)
      || typeof sessionSecret !== 'string' || !/^[a-f0-9]{64}$/.test(sessionSecret)
      || typeof mongoUri !== 'string' || !/^mongodb(?:\+srv)?:\/\//.test(mongoUri)) {
    throw new Error('Invalid configuration');
  }
  const uri = new URL(mongoUri);
  if (secure && (!uri.username || !uri.password || !uri.pathname.slice(1)
      || !['mongodb:', 'mongodb+srv:'].includes(uri.protocol)
      || (uri.protocol === 'mongodb:' && uri.searchParams.get('tls') !== 'true')
      || [...uri.searchParams].some(([name, value]) =>
        /^(?:tls|ssl)/i.test(name) && !(name === 'tls' && value === 'true')))) {
    throw new Error('Invalid database transport configuration');
  }
  return { origin, secure, mongoUri, sessionSecret };
}

function validCredentials(body, signup) {
  const { username, password, confirmPassword } = body ?? {};
  return typeof username === 'string' && /^[A-Za-z0-9_.-]{3,40}$/.test(username.trim())
    && typeof password === 'string' && password.length > 0 && Buffer.byteLength(password) <= 72
    && (!signup || (password.length >= 8 && password === confirmPassword));
}

function validRecipe(body) {
  const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
  let ingredients;
  try {
    ingredients = JSON.parse(body.ingredientsJson);
  } catch {
    return false;
  }
  const image = typeof body.image === 'string' && body.image.length <= 2048 ? URL.parse(body.image) : null;
  return text(body.title, 120) && text(body.description, 2_000) && text(body.instructions, 8_000)
    && ['Breakfast', 'Lunch', 'Dinner', 'Dessert', 'Snack', 'Other'].includes(body.category)
    && (body.cook_time === '' || (typeof body.cook_time === 'string' && /^\d{1,4}$/.test(body.cook_time)))
    && (body.image === '' || (image?.protocol === 'https:' && !image.username && !image.password))
    && Array.isArray(ingredients) && ingredients.length > 0 && ingredients.length <= 30
    && ingredients.every((item) => text(item, 120));
}

async function start() {
  const { origin, secure, mongoUri, sessionSecret } = await configuration();
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 3_000, maxPoolSize: 8, autoIndex: true });
  await User.init();
  const client = mongoose.connection.getClient();
  const store = MongoStore.create({ client, dbName: mongoose.connection.name, touchAfter: 60 });
  store.on('error', () => console.error('Recipe session store unavailable.'));
  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', 'simple');
  app.set('views', path.join(__dirname, 'views'));

  let closing = false;
  app.get('/__ready', async (_req, res) => {
    try {
      if (closing || mongoose.connection.readyState !== 1) throw new Error('Unavailable');
      await client.db(mongoose.connection.name).command({ ping: 1 }, { timeoutMS: 500 });
      res.status(200).send('ready');
    } catch {
      res.status(503).send('unavailable');
    }
  });

  const web = express.Router();
  app.use(prefix, web);
  web.use((req, res, next) => {
    if (req.headers.host !== origin.host || (secure && req.headers['x-forwarded-proto'] !== 'https')) {
      return res.status(400).send('Invalid origin');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.method !== 'POST') return res.set('allow', 'GET, HEAD, POST').status(405).end();
      if (req.get('origin') !== origin.origin) return res.status(403).send('Invalid origin');
      if (!writePath.test(req.path)) return res.status(404).send('Not found');
      if (!req.is('application/x-www-form-urlencoded')) return res.status(415).end();
    }
    const nonce = randomBytes(16).toString('base64');
    Object.assign(res.locals, { prefix, nonce });
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  });

  const bootstrap = path.dirname(require.resolve('bootstrap/package.json'));
  const [bootstrapCss, layoutCss, recipesCss] = await Promise.all([
    readFile(path.join(bootstrap, 'dist/css/bootstrap.min.css'), 'utf8'),
    readFile(path.join(__dirname, 'public/css/layout.css'), 'utf8'),
    readFile(path.join(__dirname, 'public/css/recipes.css'), 'utf8'),
  ]);
  const siteCss = bootstrapCss + '\n' + layoutCss;
  const recipesPageCss = siteCss + '\n' + recipesCss;
  web.get('/css/site.css', (_req, res) => res.type('css').send(siteCss));
  web.get('/css/recipes-page.css', (_req, res) => res.type('css').send(recipesPageCss));
  web.get('/js/bootstrap.bundle.min.js', (_req, res) => res.sendFile(path.join(bootstrap, 'dist/js/bootstrap.bundle.min.js')));
  web.use(express.static(path.join(__dirname, 'public'), { redirect: false }));
  web.use(express.urlencoded({ extended: false, limit: '32kb', parameterLimit: 16 }));
  web.use((req, res, next) => {
    if (req.method === 'POST') {
      if (!req.body) return res.status(400).send('Invalid form');
      if (req.path === '/auth/signup' || req.path === '/auth/login') {
        if (!validCredentials(req.body, req.path === '/auth/signup')) return res.status(400).send('Invalid credentials');
        req.body.username = req.body.username.trim();
      }
      if ((req.path === '/recipes' || (recipePath.test(req.path) && req.query._method === 'PUT'))
          && !validRecipe(req.body)) return res.status(400).send('Invalid recipe');
      if (req.path.endsWith('/comments/new')
          && (typeof req.body.comment !== 'string' || !req.body.comment.trim() || req.body.comment.length > 1_000)) {
        return res.status(400).send('Invalid comment');
      }
      if (recipePath.test(req.path) && req.query._method === 'PUT') req.method = 'PUT';
      if ((recipePath.test(req.path) || commentPath.test(req.path)) && req.query._method === 'DELETE') {
        req.method = 'DELETE';
      }
    }
    next();
  });
  web.use(session({
    name: 'phm.recipe.sid',
    store,
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    proxy: secure,
    cookie: { path: prefix, sameSite: 'lax', secure, httpOnly: true, maxAge: 3_600_000 },
  }));
  web.use((req, res, next) => {
    res.locals.user = req.session.user ?? null;
    const redirect = res.redirect.bind(res);
    res.redirect = (location) => redirect(303, prefix + location);
    next();
  });
  web.param('recipeId', (_req, res, next, value) => (
    new RegExp(`^${recipeId}$`).test(value) ? next() : res.status(404).send('Recipe not found')
  ));
  web.use('/recipes', require('./routes/recipes.js'));
  web.use('/recipes/:recipeId/likes', require('./routes/likes.js'));
  web.use('/recipes/:recipeId/comments', require('./routes/comments.js'));
  web.use('/auth', require('./routes/auth.js'));
  web.use('/', require('./routes/root.js'));
  app.use((_req, res) => res.status(404).send('Not found'));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = [400, 404, 413, 415].includes(error.status) ? error.status : 503;
    return res.status(status).send(status < 500 ? 'Invalid request' : 'Application temporarily unavailable');
  });

  const server = app.listen(port, '0.0.0.0');
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  server.once('error', () => {
    console.error('Recipe listener failed.');
    process.exit(1);
  });
  async function stop() {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => process.exit(1), 8_000).unref();
    try {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await mongoose.disconnect();
      clearTimeout(deadline);
    } catch {
      console.error('Recipe shutdown failed.');
      process.exit(1);
    }
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

start().catch(() => {
  console.error('Recipe startup failed.');
  process.exit(1);
});
