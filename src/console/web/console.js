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

const time = stamp => typeof stamp === 'number' ? new Date(stamp).toLocaleString() : 'Unavailable';
const pill = (text, tone) => el('span', { class: 'pill' + (tone ? ' ' + tone : '') }, text);
const button = (label, onclick, className, disabled = false) => el('button',
  { type: 'button', onclick, class: className, disabled }, label);
const nav = (label, route, className = 'button') => el('a', { href: '#' + route, class: className }, label);
const external = (url, label = url) => url && /^https?:\/\//.test(url)
  ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, label) : 'Unavailable';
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

function notify(text, error = false) {
  noticeBox.textContent = text;
  noticeBox.className = error ? 'notice error' : 'notice';
  noticeBox.hidden = !text;
}

function showLogin(message = '') {
  csrf = '';
  selected = null;
  draft = { value: blankContract() };
  inventory = health = production = undefined;
  jobs = [];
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

async function runOperation(operation, options = {}, prompt = null) {
  try {
    if (prompt) {
      const accepted = await confirmation(...prompt);
      if (!accepted) return;
      options = { ...options, confirmation: accepted };
    }
    const job = await api('operation', { operation, ...options });
    notify('Operation queued. Follow its result in Activity.');
    if (job.id) {
      jobs = [{ ...job, state: 'running' }, ...jobs.filter(item => item.id !== job.id)];
      updateActivity();
      void pollJobs();
    }
    return job;
  } catch (error) { notify(error.message, true); }
}

const recordOptions = record => ({ id: record.contract.id, fingerprint: record.fingerprint });
const approvalPrompt = id => ['Approve contract', 'Review the saved fields, pinned source, and the entry or image before approving. PHM will allow this exact saved version to run or publish.', id];

function jobRows(entries) {
  return entries.length ? table(['Operation', 'Result', 'Started', 'Details'], entries.map(job => [
    job.operation.replaceAll('-', ' ') + (job.application ? ' / ' + job.application : ''),
    pill(job.state, job.state === 'succeeded' ? 'good' : ['failed', 'interrupted'].includes(job.state) ? 'bad' : ''),
    time(job.startedAt), job.detail ?? 'In progress',
  ])) : paragraph('No Console operations recorded.');
}

function updateActivity() {
  for (const node of document.querySelectorAll('[data-activity]')) {
    const entries = node.dataset.activity === 'failures'
      ? jobs.filter(job => ['failed', 'interrupted'].includes(job.state)).slice(0, 5) : jobs;
    node.replaceChildren(jobRows(entries));
  }
}

async function pollJobs() {
  if (!csrf) return;
  try {
    const fresh = await api('jobs');
    const finished = fresh.find(job => job.state !== 'running' && jobs.some(previous => previous.id === job.id && previous.state === 'running'));
    jobs = fresh;
    updateActivity();
    if (finished) {
      notify(finished.detail ?? finished.state, finished.state !== 'succeeded');
      if (['start', 'stop'].includes(finished.operation)) health = undefined;
      if (['approve', 'restore'].includes(finished.operation) && finished.state === 'succeeded') {
        inventory = await api('apps');
        if (selected?.contract.id === finished.application) {
          const updated = await api('apps/' + finished.application);
          if (selected?.contract.id === updated.contract.id) selected = updated;
        }
        if (['deployment', 'applications'].includes(route())) render();
      }
    }
  } catch (error) {
    if (csrf && route() === 'diagnostics') notify(error.message, true);
  }
}
setInterval(() => { if (!document.hidden) void pollJobs(); }, 1800);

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
    actions(button('Check production', refreshProduction), production?.launcher && external(production.launcher, 'Open production launcher')));
}

async function refreshProduction(event) {
  const trigger = event?.currentTarget;
  if (trigger) { trigger.disabled = true; trigger.textContent = 'Checking…'; }
  try {
    production = await api('production');
    if (['overview', 'applications', 'diagnostics', 'deployment'].includes(route())) render();
  } catch (error) { if (csrf) notify(error.message, true); }
  finally { if (trigger?.isConnected) { trigger.disabled = false; trigger.textContent = 'Check production'; } }
}

async function refreshLocal() {
  const [local, status] = await Promise.all([api('apps'), api('health')]);
  inventory = local;
  health = status;
}

function overview() {
  const checks = health?.checks ?? [];
  const running = checks.filter(check => /^ready|^unexpected HTTP|^health endpoint unreachable/.test(check.detail ?? '')).length;
  const unknown = checks.filter(check => check.error || !/^(ready|stopped|unexpected HTTP|health endpoint unreachable)/.test(check.detail)).length;
  const registered = inventory ? inventory.apps.length + (inventory.legacy.apps?.length ?? 0) : undefined;
  return [
    section('Overview', 'Workspace inventory, runtime health, and production availability.',
      actions(button('Refresh local status', async event => {
        event.target.disabled = true;
        try { await refreshLocal(); render(); }
        catch (error) { if (csrf) notify(error.message, true); }
      }), button('Register application', () => { draft = { value: blankContract() }; location.hash = 'editor'; }, 'primary'))),
    el('div', { class: 'stack' },
      metrics(
        metric('Registered applications', inventory?.legacy.error ? inventory.apps.length + ' known' : registered, 'Local contract and compatibility registries'),
        metric('Published applications', production?.catalog?.value?.length, 'Managed AWS catalog'),
        metric('Running locally', !health ? undefined : unknown ? running ? running + ' confirmed' : 'Unavailable' : running,
          unknown ? unknown + ' status checks unavailable' : 'Version 1 contract runtimes'),
        metric('Production host', production?.host?.value, 'EC2 state')),
      el('div', { class: 'split' },
        panel('Local environment', list([
          ['Workspace access', inventory ? 'Available' : 'Checking…'],
          ['Registered v1 contracts', inventory?.apps.length],
          ['Invalid v1 registrations', inventory?.apps.filter(app => app.error).length],
          ['Last health check', time(health?.checkedAt)],
        ]), inventory?.legacy.error && paragraph(inventory.legacy.error, 'error-text'), actions(nav('View applications', 'applications'))),
        productionPanel()),
      panel('Recent failures', el('div', { 'data-activity': 'failures' }), actions(nav('Open diagnostics', 'diagnostics')))),
  ];
}

async function openRecord(id, destination = 'applications') {
  try {
    selected = await api('apps/' + id);
    if (destination === 'editor') draft = { value: structuredClone(selected.contract), fingerprint: selected.fingerprint };
    if (route() === destination) render();
    else location.hash = destination;
  } catch (error) { if (csrf) notify(error.message, true); }
}

function localActions(record) {
  const id = record.contract.id;
  const opts = recordOptions(record);
  return actions(
    button('Edit contract', () => openRecord(id, 'editor')),
    button('Approve reviewed contract', () => runOperation('approve', opts, approvalPrompt(id)), undefined, record.approved),
    button('Start locally', () => runOperation('start', opts), 'primary', !record.approved),
    button('Stop locally', () => runOperation('stop', opts, ['Stop local application', 'This ends the current local run.', id])),
    button('Open deployment workflow', () => { location.hash = 'deployment'; }));
}

function ordinaryEnvironment(record) {
  const contract = record.contract;
  const id = contract.id;
  const required = contract.environment.required;
  const secretRefs = contract.environment.secrets;
  const settingsFields = required.map(name => el('input', { name, value: record.localSettings[name] ?? '', maxlength: 512, autocomplete: 'off' }));
  const save = async (operation, details, output) => {
    try {
      await api('operation', { operation, ...recordOptions(record), ...details });
      output.textContent = 'Saved.';
      output.className = 'muted';
    } catch (error) { output.textContent = error.message; output.className = 'error-text'; }
  };
  const settingsResult = el('p', { role: 'status' });
  const secretsResult = el('p', { role: 'status' });
  const secretName = el('select', { name: 'secret', 'aria-label': 'Secret reference' });
  const store = el('select', { name: 'store', 'aria-label': 'Storage location' }, el('option', { value: 'local' }, 'Local secret file'),
    el('option', { value: 'aws' }, 'AWS Parameter Store'));
  function updateNames() {
    secretName.replaceChildren(...secretRefs.filter(ref => store.value === 'aws' || ref.local)
      .map(ref => el('option', { value: ref.name }, ref.name)));
  }
  updateNames();
  store.addEventListener('change', updateNames);
  const secretValue = el('input', { type: 'password', autocomplete: 'off', required, maxlength: 4096 });
  const rotate = el('input', { type: 'checkbox' });
  return panel('Environment and secrets',
    paragraph('Local settings apply the next time you start the app from the Console. Production ordinary settings are part of the reviewed release contract.'),
    required.length ? el('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      const submit = event.submitter;
      submit.disabled = true;
      const values = Object.fromEntries(settingsFields.filter(field => field.value).map(field => [field.name, field.value]));
      await save('environment', { values }, settingsResult);
      submit.disabled = false;
    } },
    el('div', { class: 'fields' }, settingsFields.map(field => el('label', {}, field.name, field))),
    actions(el('button', { type: 'submit' }, 'Save local settings')), settingsResult)
      : paragraph('This contract declares no ordinary environment settings.'),
    secretRefs.length ? el('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      const submit = event.submitter;
      submit.disabled = true;
      try {
        const method = store.value;
        const name = secretName.value;
        const replace = rotate.checked;
        if (!name) throw new Error('Select a secret reference available for this storage location.');
        const value = secretValue.value;
        secretValue.value = '';
        let accepted;
        if (method === 'aws' || replace) {
          accepted = await confirmation(replace ? 'Rotate secret' : 'Create SecureString',
            'This writes the declared secret to the selected store. Running apps pick it up on a later start.', id);
          if (!accepted) return;
        }
        await save(method === 'aws' ? 'aws-secret' : 'local-secret', { name, value, replace, confirmation: accepted }, secretsResult);
      } catch (error) {
        secretsResult.textContent = error.message;
        secretsResult.className = 'error-text';
      } finally { submit.disabled = false; }
    } },
    paragraph('Local secret files are owner-only. AWS values use the declared SecureString namespace and require scoped AWS permissions.'),
    el('div', { class: 'fields' }, el('label', {}, 'Storage location', store), el('label', {}, 'Secret reference', secretName),
      el('label', {}, 'New secret value', secretValue)),
    el('label', {}, rotate, 'Replace an existing value'),
    actions(el('button', { type: 'submit' }, 'Save secret')), secretsResult)
      : paragraph('Add secret references in the contract editor to create local files or SecureStrings.'));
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
      ['Local URL', external('http://127.0.0.1:' + contract.services[0].port + contract.routing.path)],
      ['Readiness', health?.checks.find(check => check.id === id)?.detail ?? 'Check in Diagnostics'],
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
  return panel('Production applications', actions(button('Check production', refreshProduction)),
    apps === undefined ? paragraph(production?.catalog?.error ?? production?.connection?.error ?? 'Check production to load the AWS catalog.')
      : !apps.length ? paragraph('The managed production catalog has no published releases.')
        : table(['Application', 'Approved contract', 'Access', 'Status', 'Operations'], apps.map(app => [
          app.id, el('code', { title: app.contractSha256 }, app.contractSha256.slice(0, 12)),
          app.public ? external(app.url, 'Visitor URL') : external(production.launcher, 'Operator launcher'),
          production.lease?.value ? production.lease.value.project !== app.id ? 'Published'
            : production.lease.value.fingerprint !== app.contractSha256 ? 'Earlier release active'
              : production.lease.value.ready ? 'Ready' : production.lease.value.phase : 'Unavailable',
          actions(button('Activate', () => runOperation('activate', { id: app.id },
            ['Activate production', 'This starts billable EC2 capacity and uses one UTC daily activation if accepted.', app.id]),
          undefined, !production.configured),
          button('Unpublish', () => runOperation('unpublish', { id: app.id },
            ['Unpublish production release', 'This removes future selections and closes visitor access. An active session must be stopped separately.', app.id]))),
        ])),
    production?.configured && actions(button('Request production shutdown', () => runOperation('production-stop', {},
      ['Shut down production', 'This ends the current shared production session. Check the active application before proceeding.', 'shutdown']))),
    production && !production.configured && paragraph('To send start and stop requests, configure a launcher and owner-only activation file at launch. The installed launcher remains available to authorized operators.'));
}

function applications() {
  const apps = inventory?.apps;
  return [
    section('Applications', 'Inspect saved contracts and manage local or published releases.',
      actions(button('Refresh list', async event => {
        event.target.disabled = true;
        try { inventory = await api('apps'); render(); } catch (error) { if (csrf) notify(error.message, true); }
      }), button('New application', () => { draft = { value: blankContract() }; location.hash = 'editor'; }, 'primary'))),
    el('div', { class: 'stack' },
      panel('Local applications', apps === undefined ? paragraph('Loading workspace registry…')
        : apps.length ? table(['Application', 'Runtime', 'Review', 'URL'], apps.map(app => [
          app.error ? app.id : button(app.id, () => openRecord(app.id), 'inline-link'), app.mode ?? 'Unavailable',
          app.error ? pill('Invalid contract', 'bad') : pill(app.approved ? 'Approved' : 'Review required', app.approved ? 'good' : ''),
          app.url ? external(app.url) : 'Unavailable',
        ])) : paragraph('No version 1 contracts are registered. Create one or import an existing JSON contract.')),
      selected && localDetails(selected),
      inventory?.legacy.apps?.length > 0 && panel('Compatibility registry',
        paragraph('These applications retain their existing onboarding commands. Use npm run phm:app for onboarding projects and npm run phm for earlier local projects.'),
        table(['Application', 'Workflow', 'Public deployment'], inventory.legacy.apps.map(app =>
          [app.id, app.onboarding ? 'Local onboarding' : 'Legacy runtime', app.access]))),
      productionApps(), panel('Activity', el('div', { 'data-activity': 'all' }))),
  ];
}

function editor() {
  return [
    section('Contract editor', draft.fingerprint
      ? 'Changes require a fresh review and approval before use.'
      : 'Describe the application, its pinned runtime, and how PHM checks readiness.',
    draft.fingerprint && actions(button('New draft', () => { draft = { value: blankContract() }; render(); }))),
    editorForm(draft, {
      render, notice: notify,
      entry: path => api('entry', { path }),
      async archiveMetadata(path, contract) {
        const result = await api('archive', { path, contract });
        archive = path;
        return result;
      },
      validate: contract => api('validate', { contract }),
      import: (value, raw) => { draft = { value, raw, mode: 'json' }; render(); notify('JSON loaded. Validate it before saving.'); },
      async save(contract, raw) {
        if (draft.fingerprint && contract?.id !== selected?.contract.id) {
          throw new Error('Keep the registered ID. Create a new draft to register a different app.');
        }
        const { id } = await api('apps', { ...(raw === undefined ? { contract } : { raw }), fingerprint: draft.fingerprint });
        inventory = await api('apps');
        health = undefined;
        await openRecord(id, 'applications');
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
  return [
    section('Deployment', 'Prepare, review, test, and publish a pinned application release.'),
    el('div', { class: 'stack' },
      panel('Prepare the application',
        paragraph('Review the source revision, dependencies, entry point, and Dockerfile in your terminal. Place application files in workspace/packaging/ and release archives in workspace/artifacts/.'),
        el('label', {}, 'Registered application', chooser),
        actions(button('Create or import a contract', () => { draft = { value: blankContract() }; location.hash = 'editor'; }),
          id && button('Open saved contract', () => openRecord(id, 'editor'))),
        el('details', {}, el('summary', {}, 'Managed Docker packaging requirements'),
          paragraph('Build a single linux/amd64 image from a reviewed Dockerfile. Use UID/GID 1000, a readable entry file, no declared volumes, and OCI source and revision labels matching the first source pin. The app must serve /app and a health route using its configured PORT.'),
          paragraph('Tag the reviewed image as phm-managed/<application-id>:<revision>. Export it with Docker image save, gzip it, then use the archive verification below. Prepare external data services and DNS separately with the responsible operator.'))),
      id && panel('Validate, review, and test locally',
        list([['Contract', id], ['Saved fingerprint', el('code', {}, selected.fingerprint)],
          ['Approval', selected.approved ? 'Approved' : 'Review required']]),
        actions(button('Validate saved contract', async () => {
          try { await api('validate', { contract }); notify('Saved contract passed the PHM validator.'); }
          catch (error) { notify(error.message, true); }
        }),
        button('Approve reviewed contract', () => runOperation('approve', recordOptions(selected), approvalPrompt(id)), undefined, selected.approved),
        contract.runtime.mode === 'docker' && contract.runtime.driver &&
          button('Build with reviewed driver', () => runOperation('build', recordOptions(selected),
            ['Build reviewed application', 'This executes the approved local Docker driver. Review its build inputs before proceeding.', id]), undefined, !selected.approved),
        button('Start locally', () => runOperation('start', recordOptions(selected)), 'primary', !selected.approved),
        button('Stop locally', () => runOperation('stop', recordOptions(selected),
          ['Stop local application', 'This ends the current local run.', id])),
        nav('Check health and logs', 'diagnostics'))),
      id && contract.runtime.mode === 'docker' && panel('Verify and publish the production archive',
        paragraph('Validate the exported image and fill in its archive size, SHA-256 digests, and local image identity. Changing these fields requires a fresh approval.'),
        el('label', {}, 'Workspace archive path', archiveField),
        button('Calculate and verify archive metadata', async event => {
          event.target.disabled = true;
          try {
            const result = await api('archive', { path: archive, contract });
            draft = { value: { ...structuredClone(contract), ...result }, fingerprint: selected.fingerprint };
            location.hash = 'editor';
            notify('Verified archive metadata added. Save and approve this version.');
          } catch (error) { notify(error.message + ' Open the contract editor to add any required production settings.', true); }
          finally { event.target.disabled = false; }
        }),
        el('label', {}, enableVisitors, 'Allow anonymous visitors to launch this release'),
        paragraph('Visitor access requires an existing wildcard API mapping and an explicit DNS record for the project. The platform operator can provide the CNAME target.'),
        actions(button('Publish to AWS', () => runOperation('publish', {
          ...recordOptions(selected), archive, public: visitorAccess,
        }, ['Publish production release', visitorAccess
          ? 'This uploads the approved objects and enables visitors to request billable activations.'
          : 'This uploads approved objects to S3 and changes the production catalog.', id]), 'primary',
        !selected.approved || !contract.release?.production)),
        !contract.release?.production && paragraph('Save and approve a verified managed Docker release before publishing.')),
      id && contract.runtime.mode === 'native' && panel('Production packaging',
        paragraph('Managed production needs a single Docker service. Use the Docker packaging requirements above to prepare an image and switch the contract to Docker before publishing.')),
      productionApps(), panel('Activity', el('div', { 'data-activity': 'all' }))),
  ];
}

function diagnostics() {
  const apps = (inventory?.apps ?? []).filter(app => !app.error);
  const select = el('select', { 'aria-label': 'Application' }, el('option', { value: '' }, 'Choose an application'),
    apps.map(app => el('option', { value: app.id, selected: app.id === selected?.contract.id }, app.id)));
  const output = el('div', { 'aria-live': 'polite' });
  const labels = { status: 'Check health', doctor: 'Run diagnostics', logs: 'Read local logs' };
  function clear() { output.replaceChildren(); }
  select.addEventListener('change', clear);
  async function check(operation, trigger) {
    if (!select.value) { output.replaceChildren(paragraph('Choose a registered application.', 'error-text')); return; }
    trigger.disabled = true;
    output.replaceChildren(paragraph('Checking…'));
    try {
      const record = await api('apps/' + select.value);
      const { detail } = await api('operation', { operation, ...recordOptions(record) });
      output.replaceChildren(el('small', {}, labels[operation] + ' · ' + time(Date.now())), el('pre', {}, detail));
    } catch (error) { output.replaceChildren(paragraph(error.message, 'error-text')); }
    finally { trigger.disabled = false; }
  }
  return [
    section('Diagnostics', 'Check runtime readiness, configuration, and operation history.'),
    el('div', { class: 'stack' }, panel('Local runtime',
      el('label', {}, 'Application', select), actions(Object.entries(labels).map(([operation, label]) =>
        button(label, event => check(operation, event.currentTarget)))), output,
      paragraph('Logs may be unavailable after Docker exits. Applications with private references, environment settings, or Docker drivers require local operator access to logs.')),
    productionPanel(),
    panel('Production troubleshooting',
      paragraph('For a missing configuration or startup failure, confirm the reviewed image and health route first. An authorized host operator can inspect the managed service journal. Docker application logs are disabled in production when the contract has secret references.'),
      paragraph('If production status is uncertain, check the lease and host state before issuing another request. The shared host accepts one lease at a time and the activation count resets at midnight UTC.')),
    panel('Activity', el('div', { 'data-activity': 'all' }))),
  ];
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
    const form = el('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      event.submitter.disabled = true;
      try {
        await api('settings', Object.fromEntries(new FormData(form)));
        notify('Installation settings saved. Restart the Console to apply them.');
      } catch (error) { notify(error.message, true); }
      finally { event.submitter.disabled = false; }
    } },
    el('div', { class: 'fields' }, settingFields.map(([key, label, text]) => el('label', {},
      label, el('input', { name: key, value: config.overrides.includes(key) ? config.active[key] : config.saved[key], autocomplete: 'off', maxlength: 255,
        disabled: config.overrides.includes(key) }),
      el('small', {}, text + (config.overrides.includes(key) ? ' Set by the launch environment.' : ''))))),
    actions(el('button', { type: 'submit', class: 'primary' }, 'Save installation settings')));
    for (const key of config.overrides) form.append(el('input', { type: 'hidden', name: key, value: config.saved[key] }));
    placeholder.replaceWith(panel('Installation settings',
      list([['Workspace', el('code', {}, config.workspace)], ['Active AWS profile', config.active.profile || 'Local only'],
        ['Active AWS region', config.active.region || 'Unavailable'], ['Active launcher', config.active.launcher || 'Unavailable']]),
      paragraph('Set PHM_HOME to an absolute workspace location before starting the Console. Launch environment values take precedence over saved settings.'),
      form));
  } catch (error) { if (viewVersion === when && csrf) placeholder.replaceChildren(paragraph(error.message, 'error-text')); }
}

const pages = { overview, applications, editor, deployment, diagnostics, settings };
function route() {
  const name = location.hash.slice(1);
  return Object.hasOwn(pages, name) ? name : 'overview';
}

function render() {
  if (!csrf) return;
  const view = route();
  const version = ++viewVersion;
  const old = document.activeElement;
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === '#' + view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (view === 'settings') {
    page.replaceChildren(section('Settings', 'Choose the workspace and connect to your existing PHM installation.'),
      panel('Installation settings', paragraph('Loading…')));
    void settings(version);
  } else {
    page.replaceChildren(...pages[view]());
  }
  updateActivity();
  if (old && !old.isConnected && view !== 'editor') $('#main').focus({ preventScroll: true });
  if (inventory === undefined && view !== 'settings' && view !== 'editor') {
    void api('apps').then(value => {
      inventory = value;
      if (viewVersion === version) render();
    }).catch(error => { if (viewVersion === version && csrf) notify(error.message, true); });
  }
  if (view === 'overview' && !health) {
    void api('health').then(value => {
      health = value;
      if (route() === 'overview' && csrf) render();
    }).catch(error => { if (viewVersion === version && csrf) notify(error.message, true); });
  }
}

window.addEventListener('hashchange', () => {
  notify('');
  render();
  window.scrollTo(0, 0);
});
api('session').then(session => { showShell(session); void pollJobs(); }).catch(error => {
  if ($('#login').hidden) showLogin(error.message);
});
