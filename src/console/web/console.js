import { blankContract, editorForm, element as el } from './editor.js';

const $ = selector => document.querySelector(selector);
const page = $('#page');
const noticeBox = $('#notice');
let csrf = '';
let sharedReview = false;
let draft = { value: blankContract() };
let selected = null;
const registry = {};
const runtimeStatus = {};
const productionStatus = {};
const activityStatus = {};
let jobs = [];
let archive = '';
let visitorAccess = false;
let viewVersion = 0;
let activity = 0;
let selectionRequest;
let selectionError;
const submitting = new Map();
const runtimeFailuresSeen = new Set();

const time = stamp => typeof stamp === 'number' ? new Date(stamp).toLocaleString() : 'Unavailable';
const pill = (text, tone) => el('span', { class: 'pill' + (tone ? ' ' + tone : '') }, text);
let disabledReasonId = 0;
function explainDisabled(control, reason) {
  const id = 'disabled-reason-' + ++disabledReasonId;
  control.setAttribute('aria-disabled', 'true');
  control.setAttribute('aria-describedby', id);
  return el('span', { class: 'disabled-control' }, control,
    el('span', { id, class: 'disabled-reason' }, reason));
}
function button(label, onclick, className, disabled = false) {
  const reason = typeof disabled === 'string' && disabled;
  const control = el('button', { type: 'button', onclick: reason ? () => {} : onclick, class: className,
    disabled: !reason && Boolean(disabled) }, label);
  return reason ? explainDisabled(control, reason) : control;
}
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
const loading = text => el('span', { class: 'loading', role: 'status' }, text);
const resourceValue = (resource, value, label = 'Checking…') => value ??
  (resource.error ? 'Error' : resource.value === undefined ? loading(label) : 'Unavailable');
function feedback(resource, label) {
  if (resource.request && resource.value !== undefined) return loading('Refreshing ' + label + '…');
  if (resource.error) return paragraph(resource.error, 'error-text');
}
const refresh = (label, resource, run) => button(label, run, undefined, Boolean(resource.request));
const selectionProgress = () => el('div', { 'data-selection': '' },
  selectionRequest ? loading('Loading application…')
    : selectionError && paragraph(selectionError.message, 'error-text'));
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
  sharedReview = false;
  selected = null;
  draft = { value: blankContract() };
  for (const resource of [registry, runtimeStatus, productionStatus, activityStatus]) {
    resource.value = resource.error = resource.request = undefined;
  }
  selectionRequest = undefined;
  selectionError = undefined;
  submitting.clear();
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
  const session = csrf;
  const response = await fetch('/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    headers: { 'x-phm-console': '1', ...(body !== undefined && { 'content-type': 'application/json', 'x-phm-csrf': csrf }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }).catch(() => { throw new Error('Console connection lost. Refresh status after restarting it.'); });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== 'login' && session === csrf) showLogin(csrf ? result.error : '');
    throw Object.assign(new Error(result.error), { field: result.field });
  }
  return result;
}

function load(resource, path, update, received) {
  if (!csrf || resource.request) return resource.request;
  const session = csrf;
  const request = api(path).then(value => {
    if (session !== csrf) return;
    resource.value = value;
    received?.(value);
  }).catch(error => {
    if (session === csrf) resource.error = error.message;
  }).finally(() => {
    if (resource.request !== request) return;
    resource.request = undefined;
    update();
  });
  resource.error = undefined;
  resource.request = request;
  update();
  return request;
}

function showShell(session) {
  csrf = session.csrf;
  sharedReview = session.review === true;
  $('#login').hidden = true;
  $('#shell').hidden = false;
  render();
  void pollJobs();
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

const productionLifecycle = ['activate', 'production-stop', 'production-restart'];
const awsOperations = ['publish', 'unpublish', 'production-pause', 'production-resume', ...productionLifecycle];
const lifecycleOperations = ['start', 'stop', 'restart'];
const jobScope = job => awsOperations.includes(job.operation) ? 'aws' : 'local';
const activityLink = (job, label = 'View operation in Activity') => nav(label, 'activity', '', jobScope(job), job.id);
const jobTitle = job => job.operation.replaceAll('-', ' ') + (job.application ? ' / ' + job.application : '');
const appBusy = id => [...submitting.values()].some(action => action.id === id)
  || jobs.some(job => job.application === id && job.state === 'running');
const awsBusy = id => Boolean(productionStatus.request)
  || [...submitting.values()].some(action => (action.environment === 'aws' || action.operation === 'remove')
    && (!id || !action.id || !productionLifecycle.includes(action.operation) || action.id === id))
  || jobs.some(job => job.state === 'running' && (jobScope(job) === 'aws' || job.operation === 'remove')
    && (!id || !job.application || !productionLifecycle.includes(job.operation) || job.application === id));

async function runOperation(operation, options = {}, prompt = null) {
  const environment = jobScope({ operation });
  const key = options.id ?? operation;
  const session = csrf;
  const touchesProduction = environment === 'aws' || operation === 'remove';
  const independent = productionStatus.value?.lease?.value?.applications && productionLifecycle.includes(operation);
  const blocked = () => (options.id && appBusy(options.id)) || (touchesProduction && awsBusy(independent ? options.id : undefined));
  if (dialog.open || blocked()) return;
  const submission = { id: options.id, environment, operation };
  try {
    if (prompt) {
      const accepted = await confirmation(...prompt);
      if (!accepted) return;
      options = { ...options, confirmation: accepted };
    }
    if (session !== csrf || blocked()) return;
    submitting.set(key, submission);
    updateRuntime();
    if (environment === 'aws') updateProduction();
    const job = await api('operation', { operation, ...options });
    if (session !== csrf) return;
    if (job.id) {
      jobs = [{ ...job, state: 'running' }, ...jobs.filter(item => item.id !== job.id)];
      notify('Operation queued.', false, [activityLink(job)]);
      updateActivity();
      updateRuntime();
      void pollJobs();
    }
    return job;
  } catch (error) {
    if (session === csrf) notify(error.message, true, [nav('Open Activity', 'activity', '', environment)]);
  } finally {
    if (session === csrf && submitting.get(key) === submission) {
      submitting.delete(key);
      updateRuntime();
      if (environment === 'aws') updateProduction();
    }
  }
}

const recordOptions = record => ({ id: record.contract.id, fingerprint: record.fingerprint });
const approvalPrompt = id => ['Approve contract', 'Review the saved fields, pinned source, and the entry or image before approving. PHM will allow this exact saved version to run or publish.', id];

function jobDetail(job) {
  return job.state === 'succeeded' && /^ready at http:\/\/127\.0\.0\.1:/i.test(job.detail ?? '')
    ? 'Application passed its startup health check.' : job.detail ?? 'In progress';
}
function jobRows(entries) {
  if (!activityStatus.value && !entries.length) return activityStatus.error ? paragraph(activityStatus.error, 'error-text')
    : loading('Loading recent operations…');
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
    node.replaceChildren(...[jobRows(shown), activityStatus.value && activityStatus.error && feedback(activityStatus, 'activity')].filter(Boolean));
  }
  const detail = page.querySelector('[data-operation]');
  if (detail) {
    const job = entries.find(entry => entry.id === detail.dataset.operation);
    detail.replaceChildren(job ? panel(jobTitle(job), list([
      ['Result', job.state], ['Started', time(job.startedAt)], ['Details', jobDetail(job)],
    ])) : activityStatus.value ? paragraph('The operation is unavailable or has left the recent activity list.')
      : activityStatus.error ? paragraph(activityStatus.error, 'error-text') : loading('Loading operation…'));
  }
}

function pollJobs() {
  const before = jobs;
  return load(activityStatus, 'jobs', () => { updateActivity(); updateRuntime(); }, fresh => {
    const finished = fresh.filter(job => job.state !== 'running' && jobs.some(previous => previous.id === job.id && previous.state === 'running'));
    const next = [...jobs.filter(job => !before.includes(job) && !fresh.some(item => item.id === job.id)), ...fresh];
    const relevant = entries => entries.filter(job => job.state === 'running');
    const changed = JSON.stringify(relevant(jobs)) !== JSON.stringify(relevant(next));
    jobs = next;
    if (changed) updateProduction();
    for (const job of finished) {
      if (jobScope(job) === scope()) {
        notify(jobDetail(job), job.state !== 'succeeded', [activityLink(job)]);
      }
      if (jobScope(job) === 'aws') void refreshProduction();
      if (lifecycleOperations.includes(job.operation)) void refreshRuntime();
      if (job.state !== 'succeeded' || !['approve', 'restore', 'remove'].includes(job.operation)) continue;
      if (job.operation === 'remove') {
        if (selected?.contract.id === job.application) selected = null;
        if (draft.registeredId === job.application) draft = { value: blankContract() };
        if (scope() === 'local' && route() === 'applications' && routeItem() === job.application) navigate('applications');
        void refreshRuntime();
      } else if (selected?.contract.id === job.application && ['applications', 'deployment'].includes(route())) {
        void openRecord(job.application, route(), scope());
      }
      void refreshRegistry();
    }
  });
}
setInterval(() => { if (!document.hidden) void pollJobs(); }, 1800);
setInterval(() => { if (!document.hidden && scope() === 'local' && ['overview', 'applications'].includes(route())) void refreshRuntime(); }, 5000);

document.addEventListener('click', () => {
  if (csrf && Date.now() - activity > 60_000) {
    activity = Date.now();
    void api('activity', {}).catch(() => {});
  }
});

function productionValue(value, label) {
  return resourceValue(productionStatus, value, label);
}

const productionStages = {
  compute: 'Starting the shared server', contract: 'Checking the approved release',
  artifact: 'Preparing the image', configuration: 'Preparing application configuration',
  startup: 'Starting the application', readiness: 'Waiting for the health check',
  failed: 'Startup failed',
};

function productionSession(session) {
  if (!session) return 'Stopped';
  if (session.restart) return 'Restarting';
  if (session.phase === 'stopping') return 'Stopping';
  if (session.stage === 'failed' || session.phase === 'idle' && session.failure) return 'Failed';
  if (session.ready) return 'Ready';
  if (session.phase === 'active') return productionStages[session.stage] ?? 'Waiting for cleanup';
  return 'Stopped';
}

function productionPanel() {
  const production = productionStatus.value;
  const lease = production?.lease?.value;
  const capacity = lease?.capacity;
  const credits = production?.credits;
  return panel(sharedReview ? 'Shared host' : 'Production environment',
    production ? list([
      [sharedReview ? 'Docker connection' : 'AWS connection', production.connection.value ?? (production.connection.error ? 'Error' : 'Unconfigured')],
      ['Host availability', productionValue(production.host?.value)],
      ['Host phase', productionValue(lease?.phase)],
      lease?.applications ? ['Active applications', lease.applications.filter(app => app.phase !== 'idle').length]
        : ['Current application', lease?.project ?? '—'],
      lease?.project && ['Readiness', productionSession(lease)],
      lease?.deadline && ['Session deadline', time(lease.deadline)],
      capacity && ['Available memory', capacity.available.memoryMiB + ' of ' + capacity.total.memoryMiB + ' MiB'],
      capacity && ['Available CPU', capacity.available.cpuMillis / 1000 + ' of ' + capacity.total.cpuMillis / 1000 + ' vCPU'],
      capacity && ['Available storage budget', capacity.available.storageMiB + ' of ' + capacity.total.storageMiB + ' MiB'],
      !sharedReview && ['CPU credit balance', credits ? credits.balance.toLocaleString(undefined, { maximumFractionDigits: 3 })
        + ' · ' + time(credits.at) : 'Unavailable'],
      ['Last checked', time(production.checkedAt)],
    ].filter(Boolean)) : !productionStatus.error && loading('Checking the AWS connection and production resources…'),
    feedback(productionStatus, 'production status'),
    production && ['connection', 'catalog', 'lease', 'host'].map(key => {
      const result = production[key];
      const issue = result?.error ?? result?.unavailable;
      return issue && paragraph(key[0].toUpperCase() + key.slice(1) + ' · ' + issue, result.error ? 'error-text' : 'muted');
    }),
    actions(productionRefresh(), !sharedReview && nav('AWS settings', 'settings'),
      route() !== 'diagnostics' && nav('Diagnostics', 'diagnostics'), production?.launcher && external(production.launcher, 'Open production launcher')));
}

const productionViews = ['overview', 'applications', 'diagnostics', 'deployment', 'environment'];
const reviewViews = ['overview', 'applications', 'diagnostics', 'activity'];
const productionRefresh = () => refresh(sharedReview ? 'Refresh shared host' : 'Check production', productionStatus, refreshProduction);
function updateProduction() {
  if (scope() !== 'aws') { updateRuntime(); return; }
  if (!productionViews.includes(route())) return;
  if (['deployment', 'environment'].includes(route())) {
    page.querySelector('[data-publication]')?.replaceChildren(...publicationControls());
    page.querySelector('[data-aws-check]')?.replaceChildren(productionRefresh(), feedback(productionStatus, 'production status') ?? '');
    for (const fieldset of page.querySelectorAll('[data-aws-secret]')) {
      fieldset.disabled = awsBusy() || Boolean(productionStatus.error) || !productionStatus.value?.connection?.value;
    }
  } else render();
}

function refreshProduction() {
  return load(productionStatus, 'production', updateProduction);
}

const labels = { stopped: 'Stopped', starting: 'Starting', ready: 'Ready', stopping: 'Stopping',
  unhealthy: 'Unhealthy', failed: 'Failed', unknown: 'Unavailable', checking: 'Checking…', error: 'Error' };
const readRuntime = (id, registry = 'contract') => {
  const checked = runtimeStatus.value?.checks.find(item => item.id === id && item.registry === registry)
    ?? { state: runtimeStatus.error ? 'error' : runtimeStatus.value ? 'unknown' : 'checking',
      detail: runtimeStatus.error ?? (runtimeStatus.value ? 'No runtime status was returned.' : 'Checking runtime status…') };
  if (registry !== 'contract') return checked;
  const latest = jobs.find(job => job.application === id && (job.operation === 'remove' || lifecycleOperations.includes(job.operation)));
  if (latest?.operation === 'remove') return checked;
  const pending = [...submitting.values()].find(action => action.id === id && lifecycleOperations.includes(action.operation));
  const operation = pending?.operation ?? (latest?.state === 'running' ? latest.operation : undefined);
  if (operation) {
    return { state: operation === 'stop' || operation === 'restart' && ['ready', 'unhealthy', 'stopping'].includes(checked.state)
      ? 'stopping' : 'starting', detail: 'The Console is ' + ({ stop: 'stopping', start: 'starting', restart: 'restarting' })[operation] + ' this application.' };
  }
  if (latest?.finishedAt && runtimeStatus.value?.checkedAt < latest.finishedAt && !runtimeStatus.error) {
    return { state: 'checking', detail: 'Checking runtime status after the operation…' };
  }
  if (latest && ['ready', 'unhealthy'].includes(checked.state)) runtimeFailuresSeen.add(latest.id);
  if (checked.state === 'stopped' && latest?.state === 'failed' && !runtimeFailuresSeen.has(latest.id)
      && latest.operation !== 'stop' && Date.now() - latest.finishedAt < 15 * 60_000) {
    return { state: 'failed', detail: latest.detail, job: latest };
  }
  return checked;
};

const statePill = runtime => runtime.state === 'checking' ? loading(labels.checking) : pill(labels[runtime.state], runtime.state === 'ready' ? 'good'
  : ['failed', 'unhealthy', 'error'].includes(runtime.state) ? 'bad' : '');
const runtimeCell = (id, part, registry = 'contract') =>
  el(part === 'actions' ? 'div' : 'span', { 'data-runtime': id, 'data-part': part, 'data-registry': registry });
const refreshButton = () => el('span', { 'data-refresh-runtime': '' },
  refresh('Refresh local status', runtimeStatus, refreshRuntime));
function updateRuntime() {
  if (scope() !== 'local') return;
  for (const node of page.querySelectorAll('[data-refresh-runtime]')) {
    if (node.firstChild?.disabled === Boolean(runtimeStatus.request)) continue;
    node.replaceChildren(refresh('Refresh local status', runtimeStatus, refreshRuntime));
  }
  for (const node of page.querySelectorAll('[data-local-check]')) {
    node.replaceChildren(...[feedback(runtimeStatus, 'local status')].filter(Boolean));
  }
  for (const node of page.querySelectorAll('[data-runtime]')) {
    const { runtime: id, part, registry } = node.dataset;
    const state = readRuntime(id, registry);
    const record = selected?.contract.id === id ? selected : null;
    const blocked = appBusy(id) ? 'Wait for the current operation to finish.'
      : runtimeStatus.request ? 'Wait for the local status check to finish.' : runtimeStatus.error;
    const signature = JSON.stringify([state, record?.approved, blocked, record?.removalBlock, part === 'remove' && awsBusy()]);
    if (signature === node.dataset.signature) continue;
    node.dataset.signature = signature;
    if (part === 'state') node.replaceChildren(statePill(state));
    if (part === 'detail') node.replaceChildren(state.detail);
    if (part === 'url') node.replaceChildren(state.url ? external(state.url) : '—');
    if (part === 'actions' && record) node.replaceChildren(localLifecycle(record, state, blocked));
    if (part === 'remove' && record) node.replaceChildren(removalAction(record, state, blocked));
  }
  for (const fieldset of page.querySelectorAll('[data-local-actions]')) {
    fieldset.disabled = appBusy(fieldset.dataset.localActions);
  }
  const overview = page.querySelector('[data-local-summary]');
  if (overview) {
    const health = runtimeStatus.value;
    const inventory = registry.value;
    const checks = (health?.checks ?? []).map(item => ({ ...item, ...readRuntime(item.id, item.registry) }));
    const active = checks.filter(item => ['ready', 'starting', 'stopping', 'unhealthy'].includes(item.state));
    const unknown = checks.filter(item => item.state === 'unknown').length;
    const running = active.filter(item => ['ready', 'unhealthy'].includes(item.state)).length;
    const registered = inventory ? inventory.apps.length + (inventory.legacy.apps?.length ?? 0) : undefined;
    overview.replaceChildren(metrics(
      metric('Registered applications', resourceValue(registry, registered, 'Loading…'), 'Local contract and compatibility registries'),
      metric('Running locally', resourceValue(runtimeStatus, health && (unknown ? running + ' confirmed' : running)),
        unknown ? unknown + (unknown === 1 ? ' status check unavailable' : ' status checks unavailable') : 'Ready or unhealthy runtimes'),
      metric('In progress', resourceValue(runtimeStatus, health && active.filter(item => ['starting', 'stopping'].includes(item.state)).length),
        'Applications starting or stopping')),
    panel('Active applications', active.length ? table(['Application', 'Status', 'URL'], active.map(item => [
      item.registry === 'contract' ? button(item.id, () => openRecord(item.id), 'inline-link') : item.id,
      statePill(item), item.url ? external(item.url) : '—',
    ])) : health ? paragraph(unknown ? 'No active runtimes were confirmed. Some status checks were unavailable.'
      : 'No active local applications were detected.')
      : !runtimeStatus.error && loading('Checking runtime status…'),
    feedback(runtimeStatus, 'local status'), feedback(registry, 'the workspace registry'),
    health && paragraph('Last checked · ' + time(health.checkedAt)),
    inventory?.legacy.error && paragraph(inventory.legacy.error, 'error-text'), actions(nav('View applications', 'applications'))));
  }
}

function refreshRuntime() {
  return load(runtimeStatus, 'health', updateRuntime);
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
  const production = productionStatus.value;
  return [section(sharedReview ? 'Local shared-host review' : 'AWS overview',
    sharedReview ? 'Real Docker applications with local review data.' : 'Connection, permissions, and production activity.'),
    el('div', { class: 'stack' },
      metrics(metric(sharedReview ? 'Review applications' : 'Published applications', productionValue(production?.catalog?.value?.length),
        sharedReview ? 'Pinned releases' : 'Managed AWS catalog'),
      metric(sharedReview ? 'Shared host' : 'Production host', productionValue(production?.host?.value), sharedReview ? 'Local state' : 'EC2 state')),
      productionPanel(),
      panel('Recent failures', el('div', { 'data-activity': 'failures' }), actions(nav('Open Activity', 'activity'))))];
}

async function openRecord(id, destination = 'applications', environment = scope()) {
  if (selectionRequest?.id === id && selectionRequest.origin === location.hash) return;
  const request = { id, origin: location.hash, session: csrf };
  selectionRequest = request;
  selectionError = undefined;
  const current = () => selectionRequest === request && request.session === csrf && request.origin === location.hash;
  const showProgress = () => {
    for (const node of page.querySelectorAll('[data-selection]')) {
      node.replaceChildren(...[selectionRequest ? loading('Loading application…')
        : selectionError && paragraph(selectionError.message, 'error-text')].filter(Boolean));
    }
  };
  showProgress();
  try {
    const record = await api('apps/' + id);
    if (!current()) return;
    selected = record;
    if (destination === 'editor') draft = { value: structuredClone(selected.contract), fingerprint: selected.fingerprint, registeredId: id };
    const item = destination === 'applications' && environment === 'local' ? id : undefined;
    selectionRequest = undefined;
    if (route() === destination && scope() === environment && routeItem() === item) render();
    else navigate(destination, environment, item);
  } catch (error) {
    if (current()) selectionError = { id, message: error.message };
  } finally {
    if (selectionRequest === request) {
      selectionRequest = undefined;
      showProgress();
    }
  }
}

function localLifecycle(record, runtime, blocked) {
  const id = record.contract.id;
  const opts = recordOptions(record);
  const canStop = record.approved || record.contract.runtime.mode === 'native' || !record.contract.runtime.driver;
  const details = nav('Diagnostics', 'diagnostics', 'button', 'local', id);
  if (runtime.state === 'ready' || runtime.state === 'unhealthy' || runtime.state === 'failed' && runtime.startedAt) {
    return actions(runtime.url && external(runtime.url, 'Open application'),
      button('Stop locally', () => runOperation('stop', opts, ['Stop local application', 'This ends the current local run.', id]), undefined, blocked || !canStop && 'Approve the reviewed driver before stopping the application.'),
      button('Restart locally', () => runOperation('restart', opts, ['Restart local application', 'This stops and starts the reviewed application.', id]),
        undefined, blocked || !record.approved && 'Review and approve the saved contract first.'), details);
  }
  if (runtime.state === 'starting' || runtime.state === 'stopping') {
    return actions(paragraph(runtime.detail), runtime.job && activityLink(runtime.job), details);
  }
  if (runtime.state === 'checking') return loading(runtime.detail);
  if (runtime.state === 'unknown' || runtime.state === 'error') return actions(refreshButton(), details);
  const failed = runtime.state === 'failed';
  return actions(button(failed ? 'Retry start' : 'Start locally', () => runOperation('start', opts), 'primary', blocked || !record.approved && 'Review and approve the saved contract first.'),
    details, failed && runtime.job && activityLink(runtime.job, 'View failed operation'));
}

function localActions(record) {
  const id = record.contract.id;
  return [
    runtimeCell(id, 'actions'),
    el('fieldset', { 'data-local-actions': id, class: 'action-group' }, actions(button('Edit contract', () => openRecord(id, 'editor', 'local')),
      button('Approve reviewed contract', () => runOperation('approve', recordOptions(record), approvalPrompt(id)), undefined, record.approved && 'This contract is already approved.'),
      record.contract.runtime.mode === 'docker' && record.contract.runtime.driver &&
        button('Build with reviewed driver', () => runOperation('build', recordOptions(record),
          ['Build reviewed application', 'This executes the approved local Docker driver. Review its build inputs before proceeding.', id]), undefined, !record.approved && 'Review and approve the saved contract first.'),
      nav('Environment', 'environment', 'button', 'local', id),
      button('Open AWS deployment', () => navigate('deployment', 'aws')))),
  ];
}

function removalAction(record, runtime, blocked) {
  const id = record.contract.id;
  if (record.removalBlock) return paragraph(record.removalBlock);
  const stopped = runtime.state === 'stopped' || runtime.state === 'failed' && !runtime.startedAt;
  return actions(button('Remove application', () => runOperation('remove', recordOptions(record),
    ['Remove application', 'Remove the registered contract, its approval, and saved contract history. PHM keeps the original source, images, archives, settings, secrets, logs, application data, and AWS resources.', id]),
  'danger', blocked || !stopped && 'Stop the local application first.'
    || awsBusy() && 'Wait for the current AWS operation to finish.'));
}

function ordinaryEnvironment(record, saved) {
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
      await submitSettings(event.submitter, record, 'environment', { values }, result, saved);
    } },
    el('fieldset', { class: 'action-group stack', 'data-local-actions': id },
      el('div', { class: 'fields' }, settingsFields.map(field => el('label', {}, field.name, field))),
      actions(el('button', { type: 'submit' }, 'Save local settings')), result))
      : paragraph('This contract declares no ordinary environment settings.'),
    secretForm(record, false, saved));
}

async function submitSettings(submit, record, operation, values, result, saved) {
  const id = record.contract.id;
  if (appBusy(id) || operation === 'aws-secret' && awsBusy()) return;
  const session = csrf;
  submitting.set(id, { id, operation, environment: operation === 'aws-secret' ? 'aws' : 'local' });
  updateRuntime();
  if (operation === 'aws-secret') updateProduction();
  submit.disabled = true;
  try {
    await api('operation', { operation, ...recordOptions(record), ...values });
    result.textContent = 'Saved.';
    result.className = 'muted';
    saved?.();
  } catch (error) {
    result.textContent = error.message;
    result.className = 'error-text';
  } finally {
    submit.disabled = false;
    if (session === csrf) {
      submitting.delete(id);
      updateRuntime();
      if (operation === 'aws-secret') updateProduction();
    }
  }
}

function secretForm(record, aws = false, saved) {
  const { id, environment } = record.contract;
  const references = environment.secrets.filter(ref => aws || ref.local);
  if (!references.length) return paragraph(aws ? 'This contract declares no AWS secret references.'
    : 'Enable a local secret file on a reference in the contract editor to store its value here.');
  const result = el('p', { role: 'status' });
  const secretName = el('select', { 'aria-label': 'Secret reference' },
    references.map(ref => el('option', { value: ref.name }, ref.name)));
  const secretValue = el('input', { type: 'password', autocomplete: 'off', required: true, maxlength: 4096 });
  const rotate = el('input', { type: 'checkbox' });
  const blocked = aws && (awsBusy() || Boolean(productionStatus.error) || !productionStatus.value?.connection?.value);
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
      { name, value, replace, confirmation: accepted }, result, saved);
  } },
  paragraph(aws ? 'Parameter Store writes require an AWS profile with scoped SecureString access.'
    : 'Local secret values are saved in owner-only files.'),
  el('fieldset', { disabled: blocked, class: 'stack', ...(aws ? { 'data-aws-secret': id } : { 'data-local-actions': id }) },
    el('legend', {}, aws ? 'AWS Parameter Store' : 'Local secret file'),
    el('div', { class: 'fields' }, el('label', {}, 'Secret reference', secretName), el('label', {}, 'New secret value', secretValue)),
    el('label', {}, rotate, 'Replace an existing value'),
    actions(el('button', { type: 'submit' }, 'Save secret')), result));
}

function applicationEnvironment() {
  const environment = scope();
  const aws = environment === 'aws';
  const id = routeItem() ?? selected?.contract.id;
  const apps = registry.value?.apps.filter(app => !app.error) ?? [];
  const select = el('select', { 'aria-label': 'Application', onchange: event => {
    if (event.target.value) navigate('environment', environment, event.target.value);
  } }, el('option', { value: '', selected: !id }, 'Choose an application'),
  apps.map(app => el('option', { value: app.id, selected: app.id === id }, app.id)));
  const report = el('div', { class: 'stack' });
  const form = el('div', { class: 'stack' });
  async function readSettings() {
    try {
      const data = await api('environment/' + id + (aws ? '/aws' : ''));
      if (!report.isConnected) return;
      const rows = data[environment];
      report.replaceChildren(rows.length ? table(['Variable', 'Stage', 'Type', 'Status', 'Source or value', 'After a change'],
        rows.map(row => [el('code', {}, row.name), row.stage, row.kind, pill(row.state, row.state === 'configured' ? 'good' : ''),
          el('div', {}, row.value !== undefined && el('code', {}, row.value), el('small', {}, row.source)), row.change]))
        : paragraph('No environment variables are declared for this application.'));
    } catch (error) { if (report.isConnected) report.replaceChildren(paragraph(error.message, 'error-text')); }
  }
  if (id) {
    report.replaceChildren(loading('Loading environment…'));
    void readSettings();
    void api('apps/' + id).then(record => {
      if (!form.isConnected) return;
      form.replaceChildren(aws ? panel('AWS runtime settings',
        paragraph('Edit ordinary AWS values in the release contract. The saved values apply after review, publication and a new session.'),
        actions(button('Edit release contract', () => openRecord(id, 'editor', 'aws')),
          el('span', { 'data-aws-check': '' }, productionRefresh(), feedback(productionStatus, 'production status'))),
        secretForm(record, true, readSettings)) : ordinaryEnvironment(record, readSettings));
    }).catch(error => { if (form.isConnected) form.replaceChildren(paragraph(error.message, 'error-text')); });
  } else report.append(registry.value ? paragraph('Choose a registered application.')
    : feedback(registry, 'the workspace registry') ?? loading('Loading workspace registry…'));
  return [section(aws ? 'AWS environment' : 'Local environment', 'Build inputs, runtime values, and secret references.',
    actions(id && nav(aws ? 'Local environment' : 'AWS environment', 'environment', 'button', aws ? 'local' : 'aws', id))),
    el('div', { class: 'stack' }, panel(id ?? 'Application', el('label', {}, 'Application', select), report,
      id && actions(button('Refresh configuration', readSettings))), form)];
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
    record.history.length > 0 && el('fieldset', { class: 'action-group stack', 'data-local-actions': id },
      el('label', {}, 'Previous approved contract', historical),
      actions(button('Review approved version', async () => {
        try {
          const result = await api('apps/' + id + '/history/' + historical.value);
          preview.replaceChildren(el('pre', {}, JSON.stringify(result.contract, null, 2)));
        } catch (error) { preview.replaceChildren(paragraph(error.message, 'error-text')); }
      }), button('Restore approved version', () => runOperation('restore', { ...recordOptions(record), previous: historical.value },
        ['Restore local contract', 'This replaces the current local contract with the chosen approved bytes. Publication is a separate operation.', id]))), preview)),
    panel('Remove application',
      paragraph('Stop the application and unpublish any production release first. PHM checks the production catalog and lease before removing the local registration.'),
      runtimeCell(id, 'remove')));
}

function productionApps() {
  const production = productionStatus.value;
  const apps = production?.catalog?.value;
  const lease = production?.lease?.value;
  const host = production?.host?.value;
  const sharedHost = Array.isArray(lease?.applications);
  const runningApps = lease?.applications ?? (lease?.project ? [lease] : []);
  const active = new Map(runningApps.map(app => [app.project, app]));
  const operatorProject = runningApps.find(app => app.phase === 'active')?.project;
  const rows = apps?.concat(runningApps.filter(app => app.phase !== 'idle' && !apps.some(entry => entry.id === app.project))
    .map(app => ({ id: app.project, contractSha256: app.fingerprint, unpublished: true })));
  const connected = Boolean(production?.connection?.value);
  const available = connected && production.configured;
  const busy = awsBusy() || Boolean(productionStatus.error);
  const connectionReason = !connected && (production?.connection?.error ?? production?.connection?.unavailable
    ?? productionStatus.error ?? 'Check the AWS connection before retrying.');
  const controlReason = connectionReason || !available && (production?.controlError ?? 'Configure launcher access in AWS Settings.');
  const busyReason = 'Wait for the current operation or status check to finish.';
  const maintenance = lease?.maintenance === true;
  const startReason = controlReason || maintenance && 'Resume activations after maintenance.'
    || (sharedHost ? lease.phase === 'stopping' : lease && lease.phase !== 'idle' || host && host !== 'stopped')
      && 'Wait for the host to finish its current session or shutdown.';
  const issue = production?.catalog?.error ?? production?.connection?.error;
  const unavailable = production?.catalog?.unavailable ?? production?.connection?.unavailable;
  return panel(sharedReview ? 'Review applications' : 'Published applications',
    actions(productionRefresh(), !sharedReview && nav('AWS settings', 'settings')),
    feedback(productionStatus, 'production status'),
    maintenance && paragraph('Maintenance is active. Production status and shutdown remain available.'),
    apps === undefined ? issue ? paragraph(issue, 'error-text')
      : production ? paragraph(unavailable ?? 'The production catalog is unavailable.')
        : !productionStatus.error && loading('Checking the AWS catalog…')
      : !rows.length ? paragraph('The managed production catalog has no published releases.')
        : table(['Application', 'Approved contract', 'Access', 'Status', 'Operations'], rows.map(app => {
          const session = active.get(app.id);
          const running = session?.phase === 'active';
          const earlier = running && session.fingerprint !== app.contractSha256;
          const appBlocked = (sharedHost ? awsBusy(app.id) || Boolean(productionStatus.error) : busy) || appBusy(app.id);
          const publicLink = app.public && app.url;
          const open = session?.ready && (publicLink && !earlier ? publicLink
            : operatorProject === app.id && production.launcher && production.launcher + '/app');
          return [app.displayName ?? app.id, app.contractSha256 ? el('code', { title: app.contractSha256 }, app.contractSha256.slice(0, 12)) : '—',
            app.unpublished ? 'Unpublished' : publicLink ? external(publicLink, 'Visitor URL') : external(production.launcher, 'Operator launcher'),
            lease ? el('div', {}, productionSession(session) + (earlier ? ' · Earlier release' : ''),
              session?.deadline && paragraph((session.phase === 'stopping' ? 'Cleanup deadline ' : 'Session deadline ') + time(session.deadline))) : 'Unavailable',
            actions(open && external(open, 'Open application'),
              button(sharedReview ? 'Start' : 'Activate', () => runOperation('activate', { id: app.id },
                sharedReview ? null : ['Activate production', 'This starts billable EC2 capacity.', app.id]),
              undefined, startReason || appBlocked && busyReason || app.unpublished && 'Publish an approved release first.'
                || session && session.phase !== 'idle' && 'Wait for the current application session to end.'),
              sharedHost && session && session.phase !== 'idle' && button('Stop', () => runOperation('production-stop', { id: app.id },
                [sharedReview ? 'Stop application' : 'Stop production application', 'This ends the application session after cleanup.', app.id]),
              undefined, controlReason || appBlocked && busyReason
                || session.phase === 'stopping' && !session.restart && 'Shutdown is already in progress.'),
              sharedHost && running && !app.unpublished && button('Restart', () => runOperation('production-restart', { id: app.id },
                [sharedReview ? 'Restart application' : 'Restart production application', 'This starts the selected release after cleanup.', app.id]),
              undefined, controlReason || maintenance && 'Resume activations after maintenance.' || appBlocked && busyReason),
              sharedHost && session?.ready && nav('Logs', 'diagnostics', 'button', 'aws', app.id),
              registry.value?.apps.some(item => item.id === app.id && !item.error)
                && button('Deployment', () => openRecord(app.id, 'deployment', 'aws')),
              !sharedReview && !app.unpublished && button('Unpublish', () => runOperation('unpublish', { id: app.id },
                ['Unpublish production release', 'This removes future selections and closes visitor access. An active session must be stopped separately.', app.id]),
              undefined, connectionReason || (busy || appBusy(app.id)) && busyReason))];
        })),
    actions(button(sharedReview ? 'Stop all applications' : sharedHost ? 'Stop all production applications' : 'Request production shutdown',
      () => runOperation('production-stop', {},
        [sharedReview ? 'Stop all applications' : 'Shut down production', 'This ends all active sessions after cleanup.', 'shutdown']),
      undefined, controlReason || busy && busyReason || lease?.phase === 'idle' && host === 'stopped' && 'The production host is stopped.'
        || lease?.phase === 'stopping' && 'Shutdown is already in progress.'),
      !sharedReview && button(maintenance ? 'Resume activations' : 'Pause activations',
        () => runOperation(maintenance ? 'production-resume' : 'production-pause', {}, maintenance
          ? ['Resume production activations', 'This allows new operator and public launches.', 'resume']
          : ['Pause production activations', 'Current sessions continue. New starts are blocked and queued restarts are canceled.', 'pause']),
        undefined, controlReason || busy && busyReason || !lease && (production?.lease?.error ?? production?.lease?.unavailable
          ?? 'Check the production lease before changing maintenance mode.'))),
    connected && !production.configured && paragraph(production.controlError ?? 'Launcher control is unavailable.'),
    !sharedReview && connected && paragraph('Catalog reads and the signed launcher have separate permissions. Publication and unpublishing require their own write grants.'));
}

function awsApplications() {
  if (sharedReview) return [section('Shared applications', 'Start, stop, and restart each local container independently.'), productionApps()];
  return [section('AWS applications', 'Published releases, public URLs, and production lifecycle controls.',
    actions(nav('Deploy a release', 'deployment', 'button primary'))), productionApps()];
}

function applications() {
  const inventory = registry.value;
  const apps = inventory?.apps;
  return [
    section('Local applications', 'Inspect registered contracts and manage local runtimes.',
      actions(el('span', { 'data-refresh-registry': '' },
        refresh('Refresh list', registry, () => { void refreshRegistry(); void refreshRuntime(); })),
        button('New application', () => { draft = { value: blankContract() }; navigate('editor'); }, 'primary'))),
    el('div', { class: 'stack' },
      panel('Version 1 contracts', el('div', { 'data-registry-feedback': '' }, feedback(registry, 'the workspace registry')),
        el('div', { 'data-local-check': '' }),
        apps === undefined ? !registry.error && loading('Loading workspace registry…')
        : apps.length ? table(['Application', 'Runtime', 'Review', 'Status', 'URL'], apps.map(app => [
          app.error ? app.id : button(app.id, () => openRecord(app.id), 'inline-link'), app.mode ?? 'Unavailable',
          app.error ? pill('Invalid contract', 'bad') : pill(app.approved ? 'Approved' : 'Review required', app.approved ? 'good' : ''),
          runtimeCell(app.id, 'state'), runtimeCell(app.id, 'url'),
        ])) : paragraph('No version 1 contracts are registered. Create one or import an existing JSON contract.')),
      selectionProgress(),
      selected && (!routeItem() || routeItem() === selected.contract.id) && localDetails(selected),
      inventory?.legacy.apps?.length > 0 && panel('Compatibility registry',
        paragraph('Use npm run phm:app for supervised onboarding projects and npm run phm for earlier local projects. Removal of compatibility registry entries is unsupported.'),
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
        await refreshRegistry();
        void refreshRuntime();
        await openRecord(id, scope() === 'aws' ? 'deployment' : 'applications');
        notify('Saved ' + id + ' to the local catalog.');
      },
    }),
  ];
}

function publicationControls() {
  const { value: production, request, error } = productionStatus;
  const id = selected?.contract.id;
  if (!id) return [];
  const catalog = production?.catalog;
  const connection = production?.connection;
  const issue = error ?? connection?.error ?? catalog?.error;
  const unavailable = connection?.unavailable ?? catalog?.unavailable ??
    (catalog?.value && !production.bucketConfigured ? 'Set the private artifact bucket in AWS Settings.' : undefined);
  const ready = Boolean(connection?.value && catalog?.value && production.bucketConfigured);
  return [
    actions(button('Publish to AWS', () => runOperation('publish', {
      ...recordOptions(selected), archive, public: visitorAccess,
    }, ['Publish production release', visitorAccess
      ? 'This uploads the approved objects and enables visitors to request billable activations.'
      : 'This uploads approved objects to S3 and changes the production catalog.', id]), 'primary',
    issue || !ready && 'Check AWS publication access first.' || (awsBusy() || appBusy(id)) && 'Wait for the current operation to finish.'
      || !selected.approved && 'Review and approve the saved contract first.'
      || !selected.contract.release?.production && 'Configure the production release and its archive first.')),
    production === undefined && !error ? loading('Checking AWS access for publication…')
      : request ? feedback(productionStatus, 'AWS access')
        : issue ? paragraph(issue, 'error-text') : unavailable && paragraph(unavailable),
  ].filter(Boolean);
}

function deployment() {
  const contract = selected?.contract;
  const id = contract?.id;
  const archiveField = el('input', { value: archive, placeholder: 'artifacts/hello.tar.gz', autocomplete: 'off',
    oninput: event => { archive = event.target.value; } });
  const enableVisitors = el('input', { type: 'checkbox', checked: visitorAccess,
    oninput: event => { visitorAccess = event.target.checked; } });
  const inventory = registry.value;
  const valid = (inventory?.apps ?? []).filter(app => !app.error);
  const chooser = el('select', { 'aria-label': 'Registered application', disabled: !inventory || !valid.length, onchange: event => {
    if (event.target.value) void openRecord(event.target.value, 'deployment');
    else { selected = null; render(); }
  } }, el('option', { value: '' }, 'Select a registered application'), valid.map(app =>
    el('option', { value: app.id, selected: app.id === id }, app.id)));
  return [
    section('AWS deployment', 'Prepare and publish an approved production release.'),
    el('div', { class: 'stack' },
      panel('Prepare the release',
        paragraph('Review the source revision, dependencies, entry point, and Dockerfile. Keep application files in workspace/packaging/ and AWS archives in workspace/artifacts/.'),
        el('label', {}, 'Registered application', chooser),
        feedback(registry, 'the workspace registry'),
        !inventory && !registry.error && loading('Loading workspace registry…'),
        inventory && !valid.length && paragraph('No deployable contracts were found in the workspace registry.'),
        selectionProgress(),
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
        paragraph('Visitor access uses the shared wildcard DNS and API mapping. The release ID determines the project hostname.'),
        el('div', { 'data-publication': '' }, publicationControls())),
      id && contract.runtime.mode === 'native' && panel('Production packaging',
        paragraph('Managed production requires a single Docker service. Prepare a reviewed image and switch the release contract to Docker.')),
      id && panel('Production environment', actions(nav('Environment and secrets', 'environment', 'button', 'aws', id))),
      panel('AWS access', actions(el('span', { 'data-aws-check': '' }, productionRefresh(), feedback(productionStatus, 'production status')),
        nav('AWS settings', 'settings'),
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

function logViewer(id, production = false) {
  const filter = el('input', { type: 'search', autocomplete: 'off', placeholder: 'Filter log lines' });
  const live = el('input', { type: 'checkbox' });
  const output = el('pre', { class: 'log-output', tabindex: '0', 'aria-label': 'Application log lines' });
  const status = el('p', { role: 'status' });
  let text = '';
  let timer;
  let pending = false;
  const copy = button('Copy visible logs', async () => {
    try {
      await navigator.clipboard.writeText(output.textContent);
      status.textContent = 'Copied visible logs.';
    } catch { status.textContent = 'Clipboard unavailable. Select and copy the lines manually.'; }
  }, undefined, true);
  const refreshLogs = button('Refresh logs', () => read());
  const viewer = panel(production ? 'Production logs for ' + id : 'Application logs',
    el('div', { class: 'fields' }, el('label', {}, 'Filter logs', filter), el('label', {}, live, 'Live updates')),
    actions(refreshLogs, copy), status, output);
  function draw() {
    const search = filter.value.trim().toLowerCase();
    const visible = text.split('\n').filter(line => line.toLowerCase().includes(search)).join('\n');
    if (visible !== output.textContent) output.textContent = visible;
    copy.disabled = !visible;
  }
  async function read(background = false) {
    if (pending || !viewer.isConnected) return;
    const session = csrf;
    pending = refreshLogs.disabled = true;
    if (!background) status.textContent = 'Reading logs…';
    try {
      const record = production ? undefined : await api('apps/' + id);
      if (session !== csrf || !viewer.isConnected) return;
      const result = await api('operation', production ? { operation: 'production-logs', id }
        : { operation: 'logs', ...recordOptions(record) });
      if (session !== csrf || !viewer.isConnected) return;
      const detail = result.detail?.trim();
      text = detail && !/^No .*logs\.?$/.test(detail) ? detail : '';
      draw();
      status.className = 'muted';
      status.textContent = text ? 'Updated ' + time(Date.now()) : 'No log lines available for this run.';
    } catch (error) {
      status.className = 'error-text';
      status.textContent = error.message;
    } finally { pending = refreshLogs.disabled = false; }
  }
  filter.addEventListener('input', draw);
  live.addEventListener('change', () => {
    clearInterval(timer);
    if (!live.checked) return;
    void read();
    timer = setInterval(() => {
      if (!viewer.isConnected) clearInterval(timer);
      else if (!document.hidden) void read(true);
    }, 4000);
  });
  if (production) setTimeout(() => void read(), 0);
  return viewer;
}

function diagnostics() {
  const inventory = registry.value;
  const options = [...(inventory?.apps ?? []).filter(app => !app.error), ...(inventory?.legacy.apps ?? [])];
  const requested = routeItem() ?? selected?.contract.id;
  const select = el('select', { 'aria-label': 'Application' }, el('option', { value: '' }, 'Choose an application'),
    options.map(app => el('option', { value: app.id, selected: app.id === requested }, app.id)));
  const output = el('div', { 'aria-live': 'polite' });
  const tools = actions();
  const operationOutput = el('div', { 'aria-live': 'polite' });
  const logs = el('div');
  let reportStatus = {};
  let operationPending = false;

  async function inspect(id) {
    if (!id) {
      reportStatus = {};
      tools.replaceChildren();
      operationOutput.replaceChildren();
      logs.replaceChildren();
      output.replaceChildren(inventory ? paragraph(options.length ? 'Choose a registered application to see its diagnostics.'
        : 'No registered applications are available for diagnostics.') : feedback(registry, 'the workspace registry')
        ?? loading('Loading workspace registry…'));
      return;
    }
    const resource = reportStatus;
    return load(resource, 'diagnostics/' + id, () => {
      if (resource !== reportStatus) return;
      const report = resource.value;
      if (!report) {
        output.replaceChildren(resource.error ? paragraph(resource.error, 'error-text') : loading('Checking runtime and health…'));
        tools.replaceChildren(refresh('Check health', resource, () => inspect(id)));
        return;
      }
      const { runtime, health, checkedAt, restriction, compatibility, operatorCommand, dependencies } = report;
      const latest = jobs.find(job => job.application === id && jobScope(job) === 'local');
      output.replaceChildren(
        ...[feedback(resource, 'the health report')].filter(Boolean),
        list([['Runtime status', statePill(runtime)],
          ['Health check', health ? el('code', {}, 'GET ' + health.path + ' · expected HTTP ' + health.status) : 'Unavailable'],
          ['Latest result', runtime.detail], ['Checked', time(checkedAt)],
          ...(runtime.startedAt ? [['Runtime started', time(runtime.startedAt)]] : []),
          ...(runtime.deadline ? [['Startup deadline', time(runtime.deadline)]] : []),
          ...(latest ? [['Latest operation', activityLink(latest, jobTitle(latest))],
            ...(latest.state === 'failed' || latest.state === 'interrupted' ? [['Operation error', latest.detail]] : [])] : []),
        ]),
        el('h3', {}, 'Dependencies'),
        dependencies?.length ? list(dependencies.map(item => [item.name, item.state + ' · ' + item.detail]))
          : paragraph('This runtime reports application readiness. Individual dependencies have no verified health checks.'),
        diagnosticHints[runtime.state] && paragraph(diagnosticHints[runtime.state]),
        restriction && paragraph(restriction),
        operatorCommand && el('pre', {}, operatorCommand),
        actions(runtime.url && external(runtime.url, 'Open application'), nav('Local applications', 'applications', 'button', 'local',
          compatibility ? undefined : id)));
      tools.replaceChildren(refresh('Check health', resource, () => inspect(id)),
        !compatibility && button('Check configuration', () => operation(id), undefined, Boolean(resource.request)));
      if (compatibility || restriction) logs.replaceChildren();
      else if (!logs.childElementCount) logs.append(logViewer(id));
    });
  }

  async function operation(id) {
    if (operationPending || reportStatus.request) return;
    const current = reportStatus;
    operationPending = true;
    const buttons = [...tools.querySelectorAll('button')].filter(control => !control.disabled);
    for (const control of buttons) control.disabled = true;
    operationOutput.replaceChildren(loading('Checking configuration…'));
    try {
      const record = await api('apps/' + id);
      const result = await api('operation', { operation: 'doctor', ...recordOptions(record) });
      if (current !== reportStatus) return;
      operationOutput.replaceChildren(el('small', {}, 'Configuration · ' + time(Date.now())), el('pre', {}, result.detail),
        ...(result.url ? [external(result.url, 'Open application')] : []));
    } catch (error) {
      if (current === reportStatus) operationOutput.replaceChildren(paragraph(error.message, 'error-text'));
    } finally {
      operationPending = false;
      for (const control of buttons) control.disabled = false;
    }
  }
  select.addEventListener('change', () => {
    if (select.value) navigate('diagnostics', 'local', select.value);
    else void inspect('');
  });
  void inspect(requested);
  if (requested) {
    const timer = setInterval(() => {
      if (!output.isConnected) clearInterval(timer);
      else if (!document.hidden && select.value === requested && !operationPending) void inspect(requested);
    }, 5000);
  }
  return [section('Local diagnostics', 'Inspect the runtime, latest health check, and available logs.'),
    el('div', { class: 'stack' }, panel('Local runtime', el('label', {}, 'Application', select), tools, output, operationOutput), logs)];
}

function awsDiagnostics() {
  const id = routeItem();
  const session = productionStatus.value?.lease?.value?.applications?.find(app => app.project === id);
  return [section(sharedReview ? 'Shared diagnostics' : 'AWS diagnostics', 'Check the connection, shared host, and application sessions.'),
    el('div', { class: 'stack' }, productionPanel(),
      session?.ready && logViewer(id, true),
      !sharedReview && panel('Production troubleshooting',
        paragraph('For a startup failure, check the approved image, recorded stage, and health route. An authorized host operator can inspect the managed service journal. Releases with declared secrets use the journal’s lifecycle diagnostics.'),
        actions(nav('Open AWS Activity', 'activity'), nav('AWS settings', 'settings'))))];
}

function operationActivity() {
  const item = routeItem();
  return [section(sharedReview ? 'Review activity' : scope() === 'aws' ? 'AWS Activity' : 'Local Activity', 'Operation progress and recent results.'),
    el('div', { class: 'stack' }, item && el('div', { 'data-operation': item }),
      panel('Recent operations', el('div', { 'data-activity': 'all' })))];
}

const settingFields = [
  ['profile', 'AWS CLI profile', 'Example phm-operator. Authenticate in your terminal using the selected profile.'],
  ['region', 'AWS region', 'Example us-east-1. Use the region of the existing PHM deployment.'],
  ['bucket', 'Private artifact bucket', 'The S3 bucket used for content-addressed contracts and archives.'],
  ['table', 'Lease and catalog table', 'The existing DynamoDB table name.'],
  ['instance', 'EC2 instance ID', 'Optional. Enables a scoped instance status check.'],
  ['launcher', 'Production launcher URL', 'Example https://demo.example.com. PHM sends the activation credential only to the configured HTTPS origin.'],
  ['activationFile', 'Activation token file', 'Enter the absolute path to the existing owner-only token file.'],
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
    el('div', { class: 'fields' }, settingFields.map(([key, label, text]) => {
      const overridden = config.overrides.includes(key);
      const control = el('input', { name: overridden ? undefined : key, 'aria-label': label,
        value: overridden ? config.active[key] : config.saved[key], autocomplete: 'off', readonly: overridden,
        maxlength: key === 'activationFile' ? 4096 : 255 });
      return el('label', {}, label, overridden ? explainDisabled(control,
        'Change the launch environment override and restart the Console.') : control, el('small', {}, text));
    })),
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
  local: { overview, applications, environment: applicationEnvironment, editor, diagnostics, activity: operationActivity, settings },
  aws: { overview: awsOverview, applications: awsApplications, environment: applicationEnvironment, deployment, editor, diagnostics: awsDiagnostics, activity: operationActivity, settings },
};
const titles = { overview: 'Overview', applications: 'Applications', editor: 'Contract editor', deployment: 'Deployment',
  environment: 'Environment', diagnostics: 'Diagnostics', activity: 'Activity', settings: 'Settings' };
function locationParts() { return location.hash.slice(1).split('/'); }
function scope() {
  if (sharedReview) return 'aws';
  const [environment] = locationParts();
  return environment === 'aws' || environment === 'deployment' ? 'aws' : 'local';
}
function route() {
  const [first, second] = locationParts();
  const view = first === 'aws' || first === 'local' ? second : first;
  return Object.hasOwn(pages[scope()], view) && (!sharedReview || reviewViews.includes(view)) ? view : 'overview';
}
function routeItem() {
  const item = locationParts()[2];
  return /^[a-z0-9-]{1,63}$/.test(item ?? '') ? item : undefined;
}

const needsRegistry = () => scope() === 'local' && ['overview', 'applications', 'diagnostics'].includes(route())
  || ['deployment', 'environment'].includes(route());
function refreshRegistry() {
  return load(registry, 'apps', () => {
    if (!needsRegistry()) return;
    if (!registry.request) render();
    else {
      const trigger = page.querySelector('[data-refresh-registry] button');
      if (trigger) trigger.disabled = true;
      const indicator = page.querySelector('[data-registry-feedback]');
      if (indicator) indicator.replaceChildren(...[feedback(registry, 'the workspace registry')].filter(Boolean));
      updateRuntime();
    }
  }, inventory => {
    if (selected && !inventory.apps.some(app => app.id === selected.contract.id && !app.error)) selected = null;
  });
}

function render() {
  if (!csrf) return;
  const view = route();
  const environment = scope();
  const version = ++viewVersion;
  const old = document.activeElement;
  $('#sections').replaceChildren(...(sharedReview ? reviewViews : Object.keys(pages[environment])).map(name => el('a', {
    href: routePath(name, environment), 'aria-current': name === view ? 'page' : undefined,
  }, environment === 'aws' && name === 'editor' ? 'Release contract' : titles[name])));
  for (const link of document.querySelectorAll('[data-environment]')) {
    link.hidden = sharedReview;
    if (link.dataset.environment === environment) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
  if (view === 'settings') {
    page.replaceChildren(section(environment === 'local' ? 'Local settings' : 'AWS settings',
      environment === 'local' ? 'Workspace and local runtime requirements.' : 'Configure the connection to the deployed PHM stack.'),
    panel(null, loading('Loading settings…')));
    void settings(version);
  } else {
    page.replaceChildren(...pages[environment][view]());
  }
  updateActivity();
  updateRuntime();
  if (old && !old.isConnected && view !== 'editor') $('#main').focus({ preventScroll: true });
  if (needsRegistry() && !registry.value && !registry.error) void refreshRegistry();
  if (environment === 'local' && ['overview', 'applications'].includes(view)
      && !runtimeStatus.value && !runtimeStatus.error) void refreshRuntime();
  const id = routeItem();
  if (environment === 'local' && view === 'applications' && id && selected?.contract.id !== id && selectionError?.id !== id) {
    void openRecord(id);
  }
  if (environment === 'aws' && productionViews.includes(view) && !productionStatus.value && !productionStatus.error) void refreshProduction();
}

window.addEventListener('hashchange', () => {
  selectionError = undefined;
  notify('');
  render();
  window.scrollTo(0, 0);
});
let reviewCheck = false;
setInterval(async () => {
  if (!sharedReview || !csrf || document.hidden || !['overview', 'applications'].includes(route())
    || dialog.open || awsBusy() || reviewCheck) return;
  const session = csrf;
  reviewCheck = true;
  try {
    const result = await api('production');
    if (session !== csrf) return;
    const previous = productionStatus.value;
    if (result.host?.value !== previous?.host?.value
        || JSON.stringify(result.lease?.value) !== JSON.stringify(previous?.lease?.value)) {
      productionStatus.value = result;
      updateProduction();
    }
  } catch { /* An explicit refresh displays a connection error. */ }
  finally { reviewCheck = false; }
}, 2500);
api('session').then(showShell).catch(error => {
  if ($('#login').hidden) showLogin(error.message);
});
