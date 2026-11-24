import { blankContract, editorForm, element as el } from './editor.js';

const $ = selector => document.querySelector(selector);
const page = $('#page');
const noticeBox = $('#notice');
let csrf = '';
let draft = { value: blankContract() };
let selected = null;
let inventory;
let health;
let production;
let jobs = [];
let archive = '';
let visitorAccess = false;
let viewVersion = 0;
let activity = 0;
let localRequest;
let productionRequest;
let jobRequest;
const runtimeFailuresSeen = new Set();

const time = stamp => typeof stamp === 'number' ? new Date(stamp).toLocaleString() : 'Unavailable';
const pill = (text, tone) => el('span', { class: 'pill' + (tone ? ' ' + tone : '') }, text);
const button = (label, onclick, className, disabled = false) => el('button',
  { type: 'button', onclick, class: className, disabled }, label);
const routePath = (view, environment = scope(), item) => '#' + environment + '/' + view + (item ? '/' + item : '');
const nav = (label, view, className = 'button', environment = scope(), item) =>
  el('a', { href: routePath(view, environment, item), class: className }, label);
const navigate = (view, environment = scope(), item) => { location.hash = routePath(view, environment, item); };
function external(url, label = url) {
  const parsed = url && URL.parse(url);
  if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash ||
      !(parsed.protocol === 'https:' || parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1')) return 'Unavailable';
  return el('a', { href: parsed.href, target: '_blank', rel: 'noopener noreferrer' }, label);
}
const panel = (title, ...children) => el('section', { class: 'panel stack' }, title && el('h2', {}, title), children);
const paragraph = (text, className = 'muted') => el('p', { class: className }, text);
const actions = (...children) => el('div', { class: 'actions' }, children);
const metrics = (...children) => el('div', { class: 'metrics' }, children);
const list = pairs => el('dl', {}, pairs.flatMap(([term, value]) => [el('dt', {}, term), el('dd', {}, value ?? 'Unavailable')]));
const metric = (title, value, detail) => el('section', { class: 'panel metric' },
  el('span', { class: 'muted' }, title), el('strong', {}, value ?? 'Unavailable'), el('small', {}, detail));
const section = (title, description, links) => el('header', { class: 'heading' },
  el('div', {}, el('h1', {}, title), paragraph(description)), links);
const table = (headers, rows) => el('div', { class: 'table-wrap' }, el('table', {},
  el('thead', {}, el('tr', {}, headers.map(title => el('th', { scope: 'col' }, title)))),
  el('tbody', {}, rows.map(row => el('tr', {}, row.map(cell => el('td', {}, cell)))))));

function notify(text, error = false, links = []) {
  noticeBox.replaceChildren(el('span', {}, text), ...(links.length ? [actions(links)] : []));
  noticeBox.className = error ? 'notice error' : 'notice';
  noticeBox.hidden = !text;
}

function showLogin(message = '') {
  csrf = '';
  selected = null;
  draft = { value: blankContract() };
  inventory = health = production = undefined;
  jobs = [];
  runtimeFailuresSeen.clear();
  archive = '';
  visitorAccess = false;
  viewVersion++;
  page.replaceChildren();
  notify('');
  if ($('#confirmation').open) $('#confirmation').close('cancel');
  $('#shell').hidden = true;
  $('#login').hidden = false;
  $('#login-message').textContent = message;
  $('#password').focus();
}

async function api(path, body) {
  const response = await fetch('/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    headers: { 'x-phm-console': '1', ...(body !== undefined && { 'content-type': 'application/json', 'x-phm-csrf': csrf }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }).catch(() => { throw new Error('Console connection lost. Refresh status after restarting it.'); });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== 'login') showLogin(csrf ? result.error : '');
    throw Object.assign(new Error(result.error), { field: result.field });
  }
  return result;
}

function showShell(session) {
  csrf = session.csrf;
  $('#login').hidden = true;
  $('#shell').hidden = false;
  render();
}

$('#login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button');
  const password = $('#password');
  submit.disabled = true;
  $('#login-message').textContent = '';
  try {
    const pending = api('login', { password: password.value });
    password.value = '';
    showShell(await pending);
  } catch (error) {
    $('#login-message').textContent = error.message;
    password.focus();
  } finally { submit.disabled = false; }
});

$('#logout').addEventListener('click', async () => {
  try {
    await api('logout', {});
    showLogin('Signed out.');
  } catch (error) { if (csrf) notify(error.message, true); }
});

const dialog = $('#confirmation');
function confirmation(label, description, expected) {
  $('#confirm-title').textContent = label;
  $('#confirm-message').textContent = description;
  $('#confirm-label').textContent = 'Type ' + expected + ' to confirm';
  const value = $('#confirm-value');
  value.value = '';
  dialog.returnValue = 'cancel';
  dialog.showModal();
  value.focus();
  return new Promise(resolve => dialog.addEventListener('close', () => {
    const choice = dialog.returnValue === 'confirm' ? value.value : '';
    value.value = '';
    if (choice && choice !== expected) notify('Confirmation did not match. The operation was cancelled.', true);
    resolve(choice === expected ? choice : undefined);
  }, { once: true }));
}

$('#confirm-form').addEventListener('submit', event => {
  if (event.submitter?.value === 'cancel') dialog.returnValue = 'cancel';
});

const awsOperations = ['publish', 'unpublish', 'activate', 'production-stop'];
const lifecycleOperations = ['start', 'stop', 'restart'];
const jobScope = job => awsOperations.includes(job.operation) ? 'aws' : 'local';
const activityLink = (job, label = 'View operation in Activity') => nav(label, 'activity', '', jobScope(job), job.id);
const jobTitle = job => job.operation.replaceAll('-', ' ') + (job.application ? ' / ' + job.application : '');
const readyUrl = job => job.state === 'succeeded' && /^ready at (http:\/\/127\.0\.0\.1:\d+\/(?:app)?)$/i.exec(job.detail ?? '')?.[1];

async function runOperation(operation, options = {}, prompt = null) {
  const environment = jobScope({ operation });
  try {
    if (prompt) {
      const accepted = await confirmation(...prompt);
      if (!accepted) return;
      options = { ...options, confirmation: accepted };
    }
    const job = await api('operation', { operation, ...options });
    if (job.id) {
      jobs = [{ ...job, state: 'running' }, ...jobs.filter(item => item.id !== job.id)];
      notify('Operation queued.', false, [activityLink(job)]);
      updateActivity();
      updateRuntime();
      if (environment === 'aws' && scope() === 'aws') render();
      void pollJobs();
    }
    return job;
  } catch (error) {
    notify(error.message, true, [nav('Open Activity', 'activity', '', environment)]);
  }
}

const recordOptions = record => ({ id: record.contract.id, fingerprint: record.fingerprint });
const approvalPrompt = id => ['Approve contract', 'Review the saved fields, pinned source, and the entry or image before approving. PHM will allow this exact saved version to run or publish.', id];

function jobDetail(job) {
  const url = readyUrl(job);
  return url ? el('span', {}, 'Ready at ', external(url)) : job.detail ?? 'In progress';
}
function jobRows(entries) {
  return entries.length ? table(['Operation', 'Result', 'Started', 'Details'], entries.map(job => [
    activityLink(job, jobTitle(job)),
    pill(job.state, job.state === 'succeeded' ? 'good' : ['failed', 'interrupted'].includes(job.state) ? 'bad' : ''),
    time(job.startedAt), jobDetail(job),
  ])) : paragraph('No Console operations recorded.');
}

function updateActivity() {
  const entries = jobs.filter(job => jobScope(job) === scope());
  for (const node of page.querySelectorAll('[data-activity]')) {
    const shown = node.dataset.activity === 'failures'
      ? entries.filter(job => ['failed', 'interrupted'].includes(job.state)).slice(0, 5) : entries;
    node.replaceChildren(jobRows(shown));
  }
  const detail = page.querySelector('[data-operation]');
  if (detail) {
    const job = entries.find(entry => entry.id === detail.dataset.operation);
    detail.replaceChildren(job ? panel(jobTitle(job), list([
      ['Result', job.state], ['Started', time(job.startedAt)], ['Details', jobDetail(job)],
    ])) : paragraph('The operation is unavailable or has left the recent activity list.'));
  }
}

function pollJobs() {
  if (!csrf || jobRequest) return jobRequest;
  const session = csrf;
  jobRequest = (async () => {
    const fresh = await api('jobs');
    if (session !== csrf) return;
    const finished = fresh.find(job => job.state !== 'running' && jobs.some(previous => previous.id === job.id && previous.state === 'running'));
    jobs = fresh;
    updateActivity();
    if (!finished) { updateRuntime(); return; }
    if (jobScope(finished) === scope()) {
      const url = readyUrl(finished);
      notify(url ? 'Application is ready.' : finished.detail ?? finished.state, finished.state !== 'succeeded',
        [activityLink(finished), ...(url ? [external(url, 'Open application')] : [])]);
    }
    if (lifecycleOperations.includes(finished.operation)) void refreshRuntime();
    if (jobScope(finished) === 'aws') {
      if (scope() === 'aws' && ['overview', 'applications', 'deployment', 'diagnostics'].includes(route())) void refreshProduction();
      else production = undefined;
    }
    if (['approve', 'restore'].includes(finished.operation) && finished.state === 'succeeded') {
      inventory = await api('apps');
      if (selected?.contract.id === finished.application) selected = await api('apps/' + finished.application);
      if (['deployment', 'applications'].includes(route())) render();
    }
  })().catch(error => {
    if (csrf && route() === 'activity') notify(error.message, true);
  }).finally(() => { jobRequest = undefined; });
  return jobRequest;
}
setInterval(() => { if (!document.hidden) void pollJobs(); }, 1800);
setInterval(() => { if (!document.hidden && scope() === 'local' && ['overview', 'applications'].includes(route())) void refreshRuntime(); }, 5000);

document.addEventListener('click', () => {
  if (csrf && Date.now() - activity > 60_000) {
    activity = Date.now();
    void api('activity', {}).catch(() => {});
  }
});

function indicator(value, empty) {
  return value?.value ?? (value?.error ? 'Unavailable' : empty);
}

function productionPanel() {
  return panel('Production environment',
    production ? list([
      ['AWS connection', indicator(production.connection)],
      ['Host availability', indicator(production.host, 'Unavailable')],
      ['Lease phase', production.lease?.value?.phase ?? 'Unavailable'],
      ['Activation allowance', production.lease?.value ? production.lease.value.remaining + ' remaining today (UTC)' : 'Unavailable'],
      ['Current application', production.lease?.value?.project ?? (production.lease?.value ? 'No active application' : 'Unavailable')],
      ['Readiness', production.lease?.value ? (production.lease.value.phase === 'idle' ? 'Host idle' : production.lease.value.ready ? 'Ready' : 'Not ready') : 'Unavailable'],
      ['Session started', production.lease?.value?.startedAt ? time(production.lease.value.startedAt) : '—'],
      ['Next shutdown deadline', production.lease?.value?.deadline ? time(production.lease.value.deadline) : '—'],
      ['Recent startup failure', production.lease?.value?.failure ?? (production.lease?.value ? 'None recorded' : 'Unavailable')],
      ['Last checked', time(production.checkedAt)],
    ]) : paragraph('Check production to read the configured AWS account, catalog, host, and lease.'),
    production && ['connection', 'catalog', 'lease', 'host'].map(key =>
      production[key]?.error && paragraph(key[0].toUpperCase() + key.slice(1) + ' · ' + production[key].error,
        key === 'connection' ? 'error-text' : 'muted')),
    actions(button('Check production', refreshProduction), nav('AWS settings', 'settings'),
      route() !== 'diagnostics' && nav('AWS troubleshooting', 'diagnostics'), production?.launcher && external(production.launcher, 'Open production launcher')));
}

function refreshProduction(event) {
  if (!csrf || productionRequest) return productionRequest;
  const trigger = event?.currentTarget;
  const session = csrf;
  if (trigger) { trigger.disabled = true; trigger.textContent = 'Checking…'; }
  productionRequest = api('production').then(value => {
    if (session !== csrf) return;
    production = value;
    if (scope() === 'aws' && ['overview', 'applications', 'diagnostics', 'deployment'].includes(route())) render();
  }).catch(error => {
    if (session !== csrf) return;
    production = { connection: { error: error.message } };
    if (scope() === 'aws' && ['overview', 'applications', 'diagnostics', 'deployment'].includes(route())) render();
  }).finally(() => {
    productionRequest = undefined;
    if (trigger?.isConnected) { trigger.disabled = false; trigger.textContent = 'Check production'; }
  });
  return productionRequest;
}

const labels = { stopped: 'Stopped', starting: 'Starting', ready: 'Ready', stopping: 'Stopping',
  unhealthy: 'Unhealthy', failed: 'Failed', unknown: 'Unavailable', checking: 'Checking…' };
const readRuntime = (id, registry = 'contract') => {
  const checked = health?.checks.find(item => item.id === id && item.registry === registry)
    ?? { state: health ? 'unknown' : 'checking', detail: health?.error ?? (health ? 'No runtime status was returned.' : 'Checking runtime status…') };
  if (registry !== 'contract') return checked;
  const latest = jobs.find(job => job.application === id && lifecycleOperations.includes(job.operation));
  if (latest?.state === 'running') {
    return { state: latest.operation === 'stop' || latest.operation === 'restart' && checked.state === 'ready' ? 'stopping' : 'starting',
      detail: 'The Console is ' + ({ stop: 'stopping', start: 'starting', restart: 'restarting' })[latest.operation] + ' this application.', job: latest };
  }
  if (latest && ['ready', 'unhealthy'].includes(checked.state)) runtimeFailuresSeen.add(latest.id);
  if (checked.state === 'stopped' && latest?.state === 'failed' && !runtimeFailuresSeen.has(latest.id)
      && latest.operation !== 'stop' && Date.now() - latest.finishedAt < 15 * 60_000) {
    return { state: 'failed', detail: latest.detail, job: latest };
  }
  return checked;
};

const statePill = runtime => pill(labels[runtime.state], runtime.state === 'ready' ? 'good'
  : ['failed', 'unhealthy'].includes(runtime.state) ? 'bad' : '');
const runtimeCell = (id, part, registry = 'contract') =>
  el(part === 'actions' ? 'div' : 'span', { 'data-runtime': id, 'data-part': part, 'data-registry': registry });
const refreshButton = () => button('Refresh local status', async event => {
  const trigger = event.currentTarget;
  trigger.disabled = true;
  try { await refreshRuntime(); } finally { trigger.disabled = false; }
});
function updateRuntime() {
  if (scope() !== 'local') return;
  for (const node of page.querySelectorAll('[data-runtime]')) {
    const { runtime: id, part, registry } = node.dataset;
    const state = readRuntime(id, registry);
    const record = selected?.contract.id === id ? selected : null;
    const signature = JSON.stringify([state, record?.approved]);
    if (signature === node.dataset.signature) continue;
    node.dataset.signature = signature;
    if (part === 'state') node.replaceChildren(statePill(state));
    if (part === 'detail') node.replaceChildren(state.detail);
    if (part === 'url') node.replaceChildren(state.url ? external(state.url) : '—');
    if (part === 'actions' && record) node.replaceChildren(localLifecycle(record, state));
  }
  const overview = page.querySelector('[data-local-summary]');
  if (overview) {
    const checks = (health?.checks ?? []).map(item => ({ ...item, ...readRuntime(item.id, item.registry) }));
    const active = checks.filter(item => ['ready', 'starting', 'stopping', 'unhealthy'].includes(item.state));
    const unknown = checks.filter(item => item.state === 'unknown').length;
    const running = active.filter(item => ['ready', 'unhealthy'].includes(item.state)).length;
    const registered = inventory ? inventory.apps.length + (inventory.legacy.apps?.length ?? 0) : undefined;
    overview.replaceChildren(metrics(
      metric('Registered applications', registered, 'Local contract and compatibility registries'),
      metric('Running locally', health && !health.error ? (unknown ? running + ' confirmed' : running) : undefined,
        unknown ? unknown + (unknown === 1 ? ' status check unavailable' : ' status checks unavailable') : 'Ready or unhealthy runtimes'),
      metric('In progress', health && !health.error ? active.filter(item => ['starting', 'stopping'].includes(item.state)).length : undefined,
        'Applications starting or stopping')),
    panel('Active applications', active.length ? table(['Application', 'Status', 'URL'], active.map(item => [
      item.registry === 'contract' ? button(item.id, () => openRecord(item.id), 'inline-link') : item.id,
      statePill(item), item.url ? external(item.url) : '—',
    ])) : paragraph(health?.error ?? (health ? 'No active local applications were detected.' : 'Checking runtime status…')),
    paragraph('Last checked · ' + time(health?.checkedAt)),
    inventory?.legacy.error && paragraph(inventory.legacy.error, 'error-text'), actions(nav('View applications', 'applications'))));
  }
}

function refreshRuntime() {
  if (!csrf || localRequest) return localRequest;
  const session = csrf;
  localRequest = api('health').then(value => {
    if (session !== csrf) return;
    health = value;
    updateRuntime();
  }).catch(error => {
    if (session !== csrf) return;
    health = { error: error.message, checks: [] };
    updateRuntime();
  }).finally(() => { localRequest = undefined; });
  return localRequest;
}

function overview() {
  return [
    section('Local overview', 'Workspace inventory and local runtime health.',
      actions(refreshButton(), button('Register application', () => { draft = { value: blankContract() }; navigate('editor'); }, 'primary'))),
    el('div', { class: 'stack' },
      el('div', { class: 'stack', 'data-local-summary': '' }),
      panel('Recent failures', el('div', { 'data-activity': 'failures' }), actions(nav('Open Activity', 'activity')))),
  ];
}

function awsOverview() {
  return [section('AWS overview', 'Connection, permissions, and production activity.'),
    el('div', { class: 'stack' },
      metrics(metric('Published applications', production?.catalog?.value?.length, 'Managed AWS catalog'),
        metric('Production host', production?.host?.value, 'EC2 state'),
        metric('Starts remaining', production?.lease?.value?.remaining, 'Resets at midnight UTC')),
      productionPanel(),
      panel('Recent failures', el('div', { 'data-activity': 'failures' }), actions(nav('Open Activity', 'activity'))))];
}

async function openRecord(id, destination = 'applications', environment = scope()) {
  try {
    selected = await api('apps/' + id);
    if (destination === 'editor') draft = { value: structuredClone(selected.contract), fingerprint: selected.fingerprint, registeredId: id };
    const item = destination === 'applications' && environment === 'local' ? id : undefined;
    if (route() === destination && scope() === environment && routeItem() === item) render();
    else navigate(destination, environment, item);
  } catch (error) { if (csrf) notify(error.message, true); }
}

function localLifecycle(record, runtime) {
  const id = record.contract.id;
  const opts = recordOptions(record);
  const canStop = record.approved || record.contract.runtime.mode === 'native' || !record.contract.runtime.driver;
  const details = nav('Diagnostics', 'diagnostics', 'button', 'local', id);
  if (runtime.state === 'ready' || runtime.state === 'unhealthy' || runtime.state === 'failed' && runtime.startedAt) {
    return actions(runtime.url && external(runtime.url, 'Open application'),
      button('Stop locally', () => runOperation('stop', opts, ['Stop local application', 'This ends the current local run.', id]), undefined, !canStop),
      button('Restart locally', () => runOperation('restart', opts, ['Restart local application', 'This stops and starts the reviewed application.', id]),
        undefined, !record.approved), details);
  }
  if (runtime.state === 'starting' || runtime.state === 'stopping') {
    return actions(paragraph(runtime.detail), runtime.job && activityLink(runtime.job), details);
  }
  if (runtime.state === 'checking') return paragraph(runtime.detail);
  if (runtime.state === 'unknown') return actions(refreshButton(), details);
  const failed = runtime.state === 'failed';
  return actions(button(failed ? 'Retry start' : 'Start locally', () => runOperation('start', opts), 'primary', !record.approved),
    details, failed && runtime.job && activityLink(runtime.job, 'View failed operation'));
}

function localActions(record) {
  const id = record.contract.id;
  return [
    runtimeCell(id, 'actions'),
    actions(button('Edit contract', () => openRecord(id, 'editor', 'local')),
      button('Approve reviewed contract', () => runOperation('approve', recordOptions(record), approvalPrompt(id)), undefined, record.approved),
      record.contract.runtime.mode === 'docker' && record.contract.runtime.driver &&
        button('Build with reviewed driver', () => runOperation('build', recordOptions(record),
          ['Build reviewed application', 'This executes the approved local Docker driver. Review its build inputs before proceeding.', id]), undefined, !record.approved),
      button('Open AWS deployment', () => navigate('deployment', 'aws'))),
  ];
}

function ordinaryEnvironment(record) {
  const contract = record.contract;
  const id = contract.id;
  const required = contract.environment.required;
  const settingsFields = required.map(name => el('input', { name, value: record.localSettings[name] ?? '', maxlength: 512, autocomplete: 'off' }));
  const result = el('p', { role: 'status' });
  return panel('Local settings and secrets',
    paragraph('Local settings apply the next time you start the app from the Console.'),
    required.length ? el('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      const values = Object.fromEntries(settingsFields.filter(field => field.value).map(field => [field.name, field.value]));
      await submitSettings(event.submitter, record, 'environment', { values }, result);
    } },
    el('div', { class: 'fields' }, settingsFields.map(field => el('label', {}, field.name, field))),
    actions(el('button', { type: 'submit' }, 'Save local settings')), result)
      : paragraph('This contract declares no ordinary environment settings.'),
    secretForm(record));
}

async function submitSettings(submit, record, operation, values, result) {
  submit.disabled = true;
  try {
    await api('operation', { operation, ...recordOptions(record), ...values });
    result.textContent = 'Saved.';
    result.className = 'muted';
  } catch (error) {
    result.textContent = error.message;
    result.className = 'error-text';
  } finally { submit.disabled = false; }
}

function secretForm(record, aws = false) {
  const { id, environment } = record.contract;
  const references = environment.secrets.filter(ref => aws || ref.local);
  if (!references.length) return paragraph(aws ? 'This contract declares no AWS secret references.'
    : 'Enable a local secret file on a reference in the contract editor to store its value here.');
  const result = el('p', { role: 'status' });
  const secretName = el('select', { 'aria-label': 'Secret reference' },
    references.map(ref => el('option', { value: ref.name }, ref.name)));
  const secretValue = el('input', { type: 'password', autocomplete: 'off', required, maxlength: 4096 });
  const rotate = el('input', { type: 'checkbox' });
  const blocked = aws && !production?.connection?.value;
  return el('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    const submit = event.submitter;
    const name = secretName.value;
    const replace = rotate.checked;
    const value = secretValue.value;
    secretValue.value = '';
    let accepted;
    if (aws || replace) {
      accepted = await confirmation(replace ? 'Rotate secret' : 'Create SecureString',
        'This writes the declared secret. Running apps pick it up on a later start.', id);
      if (!accepted) return;
    }
    await submitSettings(submit, record, aws ? 'aws-secret' : 'local-secret',
      { name, value, replace, confirmation: accepted }, result);
  } },
  paragraph(aws ? 'Parameter Store writes require an AWS profile with scoped SecureString access.'
    : 'Local secret values are saved in owner-only files.'),
  el('fieldset', { disabled: blocked, class: 'stack' }, el('legend', {}, aws ? 'AWS Parameter Store' : 'Local secret file'),
    el('div', { class: 'fields' }, el('label', {}, 'Secret reference', secretName), el('label', {}, 'New secret value', secretValue)),
    el('label', {}, rotate, 'Replace an existing value'),
    actions(el('button', { type: 'submit' }, 'Save secret')), result));
}

function localDetails(record) {
  const { contract, fingerprint } = record;
  const { id } = contract;
  const historical = el('select', { 'aria-label': 'Previous approved contract' }, record.history.map(hash => el('option', { value: hash }, hash)));
  const preview = el('div', { 'aria-live': 'polite' });
  historical.addEventListener('change', () => preview.replaceChildren());
  return el('div', { class: 'stack' },
    panel(id, list([
      ['Runtime', contract.runtime.mode],
      ['Review state', pill(record.approved ? 'Approved' : 'Review required', record.approved ? 'good' : '')],
      ['Contract fingerprint', el('code', {}, fingerprint)],
      ['Local status', runtimeCell(id, 'state')],
      ['Readiness', runtimeCell(id, 'detail')],
      ['Local URL', runtimeCell(id, 'url')],
    ]), localActions(record),
    record.history.length > 0 && el('div', { class: 'stack' },
      el('label', {}, 'Previous approved contract', historical),
      actions(button('Review approved version', async () => {
        try {
          const result = await api('apps/' + id + '/history/' + historical.value);
          preview.replaceChildren(el('pre', {}, JSON.stringify(result.contract, null, 2)));
        } catch (error) { preview.replaceChildren(paragraph(error.message, 'error-text')); }
      }), button('Restore approved version', () => runOperation('restore', { ...recordOptions(record), previous: historical.value },
        ['Restore local contract', 'This replaces the current local contract with the chosen approved bytes. Publication is a separate operation.', id]))), preview)),
    ordinaryEnvironment(record));
}

function productionApps() {
  const apps = production?.catalog?.value;
  const lease = production?.lease?.value;
  const host = production?.host?.value;
  const connected = Boolean(production?.connection?.value);
  const available = connected && production.configured;
  const busy = jobs.some(job => jobScope(job) === 'aws' && job.state === 'running');
  const canActivate = available && !busy && (!lease || lease.phase === 'idle' && lease.remaining > 0)
    && (!host || host === 'stopped');
  return panel('Published applications', actions(button('Check production', refreshProduction), nav('AWS settings', 'settings')),
    apps === undefined ? paragraph(production?.catalog?.error ?? production?.connection?.error ?? 'Checking the AWS catalog…')
      : !apps.length ? paragraph('The managed production catalog has no published releases.')
        : table(['Application', 'Approved contract', 'Access', 'Status', 'Operations'], apps.map(app => {
          const running = lease?.project === app.id && lease?.fingerprint === app.contractSha256 && lease?.ready;
          const publicLink = app.public && app.url;
          return [app.id, el('code', { title: app.contractSha256 }, app.contractSha256.slice(0, 12)),
            publicLink ? external(publicLink, 'Visitor URL') : external(production.launcher, 'Operator launcher'),
            lease ? lease.project !== app.id ? 'Published'
              : lease.fingerprint !== app.contractSha256 ? 'Earlier release active'
                : running ? 'Ready' : lease.phase : 'Unavailable',
            actions(running && external(publicLink || (production.launcher && production.launcher + '/app'), 'Open application'),
              button('Activate', () => runOperation('activate', { id: app.id },
                ['Activate production', 'This starts billable EC2 capacity and uses one UTC daily activation if accepted.', app.id]),
              undefined, !canActivate),
              button('Unpublish', () => runOperation('unpublish', { id: app.id },
                ['Unpublish production release', 'This removes future selections and closes visitor access. An active session must be stopped separately.', app.id]),
              undefined, !connected || busy))];
        })),
    actions(button('Request production shutdown', () => runOperation('production-stop', {},
      ['Shut down production', 'This ends the current shared production session. Check the active application before proceeding.', 'shutdown']),
      undefined, !available || busy || lease?.phase === 'idle' && host === 'stopped' || lease?.phase === 'stopping')),
    connected && !production.configured && paragraph(production.controlError ?? 'Launcher control is unavailable.'),
    connected && paragraph('Catalog reads and the signed launcher have separate permissions. Publication and unpublishing require their own write grants.'),
    lease?.remaining === 0 && paragraph('Today’s activation allowance is exhausted. It resets at midnight UTC.'),
    lease && lease.phase !== 'idle' && paragraph('The shared production host has a ' + lease.phase + ' lease.'));
}

function awsApplications() {
  return [section('AWS applications', 'Published releases, public URLs, and production lifecycle controls.',
    actions(nav('Deploy a release', 'deployment', 'button primary'))), productionApps()];
}

function applications() {
  const apps = inventory?.apps;
  return [
    section('Local applications', 'Inspect registered contracts and manage local runtimes.',
      actions(button('Refresh list', async event => {
        event.target.disabled = true;
        try { inventory = await api('apps'); await refreshRuntime(); render(); } catch (error) { if (csrf) notify(error.message, true); }
      }), button('New application', () => { draft = { value: blankContract() }; navigate('editor'); }, 'primary'))),
    el('div', { class: 'stack' },
      panel('Version 1 contracts', apps === undefined ? paragraph('Loading workspace registry…')
        : apps.length ? table(['Application', 'Runtime', 'Review', 'Status', 'URL'], apps.map(app => [
          app.error ? app.id : button(app.id, () => openRecord(app.id), 'inline-link'), app.mode ?? 'Unavailable',
          app.error ? pill('Invalid contract', 'bad') : pill(app.approved ? 'Approved' : 'Review required', app.approved ? 'good' : ''),
          runtimeCell(app.id, 'state'), runtimeCell(app.id, 'url'),
        ])) : paragraph('No version 1 contracts are registered. Create one or import an existing JSON contract.')),
      selected && (!routeItem() || routeItem() === selected.contract.id) && localDetails(selected),
      inventory?.legacy.apps?.length > 0 && panel('Compatibility registry',
        paragraph('Use npm run phm:app for supervised onboarding projects and npm run phm for earlier local projects.'),
        table(['Application', 'Workflow', 'Status', 'URL'], inventory.legacy.apps.map(app =>
          [app.id, app.onboarding ? 'Local onboarding' : 'Legacy runtime', runtimeCell(app.id, 'state', 'compatibility'),
            runtimeCell(app.id, 'url', 'compatibility')]))),
      inventory?.legacy.error && paragraph(inventory.legacy.error, 'error-text')),
  ];
}

function editor() {
  return [
    section(scope() === 'aws' ? 'AWS release contract' : 'Contract editor', draft.fingerprint
      ? 'Changes require a fresh review and approval before use.'
      : 'Describe the application, its pinned runtime, and how PHM checks readiness.',
    actions(draft.fingerprint && button('New draft', () => { draft = { value: blankContract() }; render(); }),
      scope() === 'local' && (draft.value.runtime?.mode === 'docker' || draft.value.release !== undefined) && nav('Edit AWS release fields', 'editor', 'button', 'aws'))),
    editorForm(draft, {
      render, notice: notify, showProduction: scope() === 'aws',
      entry: path => api('entry', { path }),
      async archiveMetadata(path, contract) {
        const result = await api('archive', { path, contract });
        archive = path;
        return result;
      },
      validate: contract => api('validate', { contract }),
      import: (value, raw, issue) => {
        draft = { value: value ?? draft.value, raw, jsonIssue: issue, mode: 'json' };
        render();
        notify(issue ? 'Draft imported. Review its JSON syntax.' : 'JSON loaded. Validate it before saving.', Boolean(issue));
      },
      async save(contract, raw) {
        if (draft.fingerprint && contract?.id !== draft.registeredId) {
          throw new Error('Keep the registered ID. Create a new draft to register a different app.');
        }
        const { id } = await api('apps', { ...(raw === undefined ? { contract } : { raw }), fingerprint: draft.fingerprint });
        inventory = await api('apps');
        void refreshRuntime();
        await openRecord(id, scope() === 'aws' ? 'deployment' : 'applications');
        notify('Saved ' + id + ' to the local catalog.');
      },
    }),
  ];
}

function deployment() {
  const contract = selected?.contract;
  const id = contract?.id;
  const archiveField = el('input', { value: archive, placeholder: 'artifacts/hello.tar.gz', autocomplete: 'off',
    oninput: event => { archive = event.target.value; } });
  const enableVisitors = el('input', { type: 'checkbox', checked: visitorAccess,
    oninput: event => { visitorAccess = event.target.checked; } });
  const chooser = el('select', { 'aria-label': 'Registered application', onchange: event => {
    if (event.target.value) void openRecord(event.target.value, 'deployment');
    else { selected = null; render(); }
  } }, el('option', { value: '' }, 'Select a registered application'), (inventory?.apps ?? []).filter(app => !app.error).map(app =>
    el('option', { value: app.id, selected: app.id === id }, app.id)));
  const publicationIssue = !production?.connection?.value ? production?.connection?.error ?? 'Check the AWS connection before publishing.'
    : !production.catalog?.value ? production.catalog?.error ?? 'Catalog read access is required.'
      : !production.bucketConfigured ? 'Set the private artifact bucket in AWS Settings.' : undefined;
  const publishing = jobs.some(job => jobScope(job) === 'aws' && job.state === 'running');
  return [
    section('AWS deployment', 'Prepare and publish an approved production release.'),
    el('div', { class: 'stack' },
      panel('Prepare the release',
        paragraph('Review the source revision, dependencies, entry point, and Dockerfile. Keep application files in workspace/packaging/ and AWS archives in workspace/artifacts/.'),
        el('label', {}, 'Registered application', chooser),
        actions(button('Create or import a contract', () => { draft = { value: blankContract() }; navigate('editor'); }),
          id && button('Open release contract', () => openRecord(id, 'editor')),
          id && button('Test locally', () => navigate('applications', 'local'))),
        el('details', {}, el('summary', {}, 'Managed Docker packaging requirements'),
          paragraph('Build a single linux/amd64 image from a reviewed Dockerfile. Use UID/GID 1000, a readable entry file, no declared volumes, and OCI source and revision labels matching the first source pin. Serve /app and a health route on the configured PORT.'),
          paragraph('Tag the reviewed image as phm-managed/<application-id>:<revision>. Export it with Docker image save, gzip it, and verify it below. Prepare external data services and DNS separately with the responsible operator.'))),
      id && panel('Review the contract',
        list([['Contract', id], ['Saved fingerprint', el('code', {}, selected.fingerprint)],
          ['Approval', selected.approved ? 'Approved' : 'Review required']]),
        actions(button('Validate saved contract', async () => {
          try { await api('validate', { contract }); notify('Saved contract passed the PHM validator.'); }
          catch (error) { notify(error.message, true); }
        }),
        button('Approve reviewed contract', () => runOperation('approve', recordOptions(selected), approvalPrompt(id)), undefined, selected.approved))),
      id && contract.runtime.mode === 'docker' && panel('Verify and publish the production archive',
        paragraph('Verify the exported image to fill its archive size, SHA-256 digests, and image identity. Save and approve the resulting contract before publishing.'),
        el('label', {}, 'Workspace archive path', archiveField),
        button('Calculate and verify archive metadata', async event => {
          event.target.disabled = true;
          try {
            const result = await api('archive', { path: archive, contract });
            draft = { value: { ...structuredClone(contract), ...result }, fingerprint: selected.fingerprint, registeredId: id };
            navigate('editor');
          } catch (error) { notify(error.message, true, [nav('Edit production settings', 'editor', '')]); }
          finally { event.target.disabled = false; }
        }),
        el('label', {}, enableVisitors, 'Allow anonymous visitors to launch this release'),
        paragraph('Visitor access requires an existing wildcard API mapping and an explicit project DNS record.'),
        actions(button('Publish to AWS', () => runOperation('publish', {
          ...recordOptions(selected), archive, public: visitorAccess,
        }, ['Publish production release', visitorAccess
          ? 'This uploads the approved objects and enables visitors to request billable activations.'
          : 'This uploads approved objects to S3 and changes the production catalog.', id]), 'primary',
        Boolean(publicationIssue) || publishing || !selected.approved || !contract.release?.production)),
        publicationIssue && paragraph(publicationIssue, 'error-text')),
      id && contract.runtime.mode === 'native' && panel('Production packaging',
        paragraph('Managed production requires a single Docker service. Prepare a reviewed image and switch the release contract to Docker.')),
      id && panel('Production secrets', secretForm(selected, true)),
      panel('AWS access', actions(button('Check production', refreshProduction), nav('AWS settings', 'settings'),
        nav('View published applications', 'applications')),
      paragraph('A successful identity check confirms authentication. Release changes also require the appropriate S3 and DynamoDB write grants.'))),
  ];
}

const diagnosticHints = {
  starting: 'Allow the runtime to finish starting, then refresh. If the startup deadline passes, review its latest operation.',
  unhealthy: 'Check the port, health route, and expected HTTP status against the reviewed app configuration.',
  failed: 'Review the startup error and the latest operation. Check the image, port, and private configuration before retrying.',
  unknown: 'Check the runtime dependency and your local permissions, then refresh this report.',
  stopped: 'Start the reviewed application from Local Applications or use the existing terminal workflow.',
  stopping: 'Wait for the runtime to finish shutting down before starting it again.',
};

function diagnostics() {
  const options = [...(inventory?.apps ?? []).filter(app => !app.error), ...(inventory?.legacy.apps ?? [])];
  const requested = routeItem() ?? selected?.contract.id;
  const select = el('select', { 'aria-label': 'Application' }, el('option', { value: '' }, 'Choose an application'),
    options.map(app => el('option', { value: app.id, selected: app.id === requested }, app.id)));
  const output = el('div', { 'aria-live': 'polite' });
  const tools = actions();
  const operationOutput = el('div', { 'aria-live': 'polite' });
  let revision = 0;

  async function inspect(id) {
    const current = ++revision;
    tools.replaceChildren();
    operationOutput.replaceChildren();
    output.replaceChildren(paragraph(id ? 'Checking runtime and health…' : 'Choose a registered application to see its diagnostics.'));
    if (!id) return;
    try {
      const report = await api('diagnostics/' + id);
      if (current !== revision || !output.isConnected) return;
      const { runtime, health, checkedAt, restriction, compatibility, operatorCommand } = report;
      const latest = (await api('jobs').catch(() => jobs)).find(job => job.application === id && jobScope(job) === 'local');
      if (current !== revision || !output.isConnected) return;
      output.replaceChildren(
        list([['Runtime status', statePill(runtime)],
          ['Health check', health ? el('code', {}, 'GET ' + health.path + ' · expected HTTP ' + health.status) : 'Unavailable'],
          ['Latest result', runtime.detail], ['Checked', time(checkedAt)],
          ...(runtime.startedAt ? [['Runtime started', time(runtime.startedAt)]] : []),
          ...(runtime.deadline ? [['Startup deadline', time(runtime.deadline)]] : []),
          ...(latest ? [['Latest operation', activityLink(latest, jobTitle(latest))],
            ...(latest.state === 'failed' || latest.state === 'interrupted' ? [['Operation error', latest.detail]] : [])] : []),
        ]),
        diagnosticHints[runtime.state] && paragraph(diagnosticHints[runtime.state]),
        restriction && paragraph(restriction),
        operatorCommand && el('pre', {}, operatorCommand),
        actions(runtime.url && external(runtime.url, 'Open application'), nav('Local applications', 'applications', 'button', 'local',
          compatibility ? undefined : id)));
      tools.replaceChildren(button('Check health', () => inspect(id)),
        ...(!compatibility ? [button('Check configuration', event => operation('doctor', id, event.currentTarget)),
          button('Read local logs', event => operation('logs', id, event.currentTarget), undefined, Boolean(restriction))] : []));
    } catch (error) {
      if (current !== revision || !output.isConnected) return;
      output.replaceChildren(paragraph(error.message, 'error-text'));
      tools.replaceChildren(button('Check health', () => inspect(id)));
    }
  }

  async function operation(name, id, trigger) {
    const current = revision;
    trigger.disabled = true;
    operationOutput.replaceChildren(paragraph(name === 'logs' ? 'Reading logs…' : 'Checking configuration…'));
    try {
      const record = await api('apps/' + id);
      const result = await api('operation', { operation: name, ...recordOptions(record) });
      if (current !== revision) return;
      const empty = name === 'logs' && (!result.detail?.trim() || /^No .*logs\.?$/.test(result.detail));
      operationOutput.replaceChildren(el('small', {}, (name === 'logs' ? 'Local logs' : 'Configuration') + ' · ' + time(Date.now())),
        empty ? paragraph('No local log output is available for this run.') : el('pre', {}, result.detail),
        ...(result.url ? [external(result.url, 'Open application')] : []));
    } catch (error) {
      if (current === revision) operationOutput.replaceChildren(paragraph(error.message, 'error-text'));
    } finally { trigger.disabled = false; }
  }
  select.addEventListener('change', () => {
    if (select.value) navigate('diagnostics', 'local', select.value);
    else void inspect('');
  });
  void inspect(requested);
  return [section('Local diagnostics', 'Inspect the runtime, latest health check, and available logs.'),
    panel('Local runtime', el('label', {}, 'Application', select), tools, output, operationOutput)];
}

function awsDiagnostics() {
  return [section('AWS diagnostics', 'Check connection, host state, and access to the production catalog and lease.'),
    el('div', { class: 'stack' }, productionPanel(),
      panel('Production troubleshooting',
        paragraph('For a startup failure, check the approved image and health route. An authorized host operator can inspect the managed service journal. Docker application logs are disabled when a release declares secrets.'),
        paragraph('Check the lease and host before repeating an unconfirmed request. The shared host accepts one lease at a time and the activation count resets at midnight UTC.'),
        actions(nav('Open AWS Activity', 'activity'), nav('AWS settings', 'settings'))))];
}

function operationActivity() {
  const item = routeItem();
  return [section(scope() === 'aws' ? 'AWS Activity' : 'Local Activity', 'Operation progress and recent results.'),
    el('div', { class: 'stack' }, item && el('div', { 'data-operation': item }),
      panel('Recent operations', el('div', { 'data-activity': 'all' })))];
}

const settingFields = [
  ['profile', 'AWS CLI profile', 'Example phm-operator. Authenticate in your terminal using the selected profile.'],
  ['region', 'AWS region', 'Example us-east-1. Use the region of the existing PHM deployment.'],
  ['bucket', 'Private artifact bucket', 'The S3 bucket used for content-addressed contracts and archives.'],
  ['table', 'Lease and catalog table', 'The existing DynamoDB table name.'],
  ['instance', 'EC2 instance ID', 'Optional. Enables a scoped instance status check.'],
  ['launcher', 'Production launcher URL', 'Example https://demo.example.com. An environment override is required for token-based control.'],
  ['projectDomain', 'Public project domain', 'Example projects.example.com. The Console uses this to display application URLs.'],
];

async function settings(when) {
  const placeholder = page.lastElementChild;
  try {
    const config = await api('settings');
    if (viewVersion !== when || !placeholder.isConnected) return;
    if (scope() === 'local') {
      placeholder.replaceWith(panel('Workspace',
        list([['Location', el('code', {}, config.workspace)]]),
        paragraph('The Console uses this repository’s workspace by default. Set PHM_HOME before launch to select a different workspace.'),
        paragraph('Native applications use Node.js 24. Docker applications require Engine 28 or later on a local socket.')));
      return;
    }
    const form = el('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      event.submitter.disabled = true;
      try {
        await api('settings', Object.fromEntries(new FormData(form)));
        notify('AWS settings saved. Restart the Console to apply them.');
      } catch (error) { notify(error.message, true); }
      finally { event.submitter.disabled = false; }
    } },
    el('div', { class: 'fields' }, settingFields.map(([key, label, text]) => el('label', {},
      label, el('input', { name: key, 'aria-label': label, value: config.overrides.includes(key) ? config.active[key] : config.saved[key], autocomplete: 'off', maxlength: 255,
        disabled: config.overrides.includes(key) }),
      el('small', {}, text + (config.overrides.includes(key) ? ' Set by the launch environment.' : ''))))),
    actions(el('button', { type: 'submit', class: 'primary' }, 'Save installation settings')));
    for (const key of config.overrides) form.append(el('input', { type: 'hidden', name: key, value: config.saved[key] }));
    placeholder.replaceWith(panel('AWS connection settings',
      list([['Active AWS profile', config.active.profile || 'Unconfigured'],
        ['Active AWS region', config.active.region || 'Unavailable'], ['Active launcher', config.active.launcher || 'Unavailable']]),
      paragraph('Launch environment values take precedence over saved settings. Refresh an expired AWS profile through the AWS CLI, then check production again.'),
      form));
  } catch (error) { if (viewVersion === when && csrf) placeholder.replaceChildren(paragraph(error.message, 'error-text')); }
}

const pages = {
  local: { overview, applications, editor, diagnostics, activity: operationActivity, settings },
  aws: { overview: awsOverview, applications: awsApplications, deployment, editor, diagnostics: awsDiagnostics, activity: operationActivity, settings },
};
const titles = { overview: 'Overview', applications: 'Applications', editor: 'Contract editor', deployment: 'Deployment',
  diagnostics: 'Diagnostics', activity: 'Activity', settings: 'Settings' };
function locationParts() { return location.hash.slice(1).split('/'); }
function scope() {
  const [environment] = locationParts();
  return environment === 'aws' || environment === 'deployment' ? 'aws' : 'local';
}
function route() {
  const [first, second] = locationParts();
  const view = first === 'aws' || first === 'local' ? second : first;
  return Object.hasOwn(pages[scope()], view) ? view : 'overview';
}
function routeItem() {
  const item = locationParts()[2];
  return /^[a-z0-9-]{1,63}$/.test(item ?? '') ? item : undefined;
}

let inventoryRequest;
let recordRequest;
function render() {
  if (!csrf) return;
  const view = route();
  const environment = scope();
  const version = ++viewVersion;
  const old = document.activeElement;
  $('#sections').replaceChildren(...Object.keys(pages[environment]).map(name => el('a', {
    href: routePath(name, environment), 'aria-current': name === view ? 'page' : undefined,
  }, environment === 'aws' && name === 'editor' ? 'Release contract' : titles[name])));
  for (const link of document.querySelectorAll('[data-environment]')) {
    if (link.dataset.environment === environment) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
  if (view === 'settings') {
    page.replaceChildren(section(environment === 'local' ? 'Local settings' : 'AWS settings',
      environment === 'local' ? 'Workspace and local runtime requirements.' : 'Configure the connection to the deployed PHM stack.'),
    panel(null, paragraph('Loading…')));
    void settings(version);
  } else {
    page.replaceChildren(...pages[environment][view]());
  }
  updateActivity();
  updateRuntime();
  if (old && !old.isConnected && view !== 'editor') $('#main').focus({ preventScroll: true });
  const needsInventory = environment === 'local' && ['overview', 'applications', 'diagnostics'].includes(view) || view === 'deployment';
  if (inventory === undefined && needsInventory && !inventoryRequest) {
    inventoryRequest = api('apps').then(value => {
      if (!csrf) return;
      inventory = value;
      if (viewVersion === version || scope() === 'local' && ['overview', 'applications', 'diagnostics'].includes(route()) || route() === 'deployment') render();
    }).catch(error => { if (csrf) notify(error.message, true); }).finally(() => { inventoryRequest = undefined; });
  }
  if (environment === 'local' && ['overview', 'applications'].includes(view)) void refreshRuntime();
  const id = routeItem();
  if (environment === 'local' && view === 'applications' && id && selected?.contract.id !== id && !recordRequest) {
    recordRequest = api('apps/' + id).then(record => {
      if (!csrf || scope() !== 'local' || route() !== 'applications' || routeItem() !== id) return;
      selected = record;
      render();
    }).catch(error => { if (csrf && routeItem() === id) notify(error.message, true); })
      .finally(() => { recordRequest = undefined; });
  }
  if (environment === 'aws' && !production && ['overview', 'applications', 'diagnostics', 'deployment'].includes(view)) void refreshProduction();
}

window.addEventListener('hashchange', () => {
  notify('');
  render();
  window.scrollTo(0, 0);
});
api('session').then(session => { showShell(session); void pollJobs(); }).catch(error => {
  if ($('#login').hidden) showLogin(error.message);
});
