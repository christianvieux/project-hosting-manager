export function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name === 'class') node.className = value;
    else if (name === 'value') node.value = value;
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) if (child !== undefined && child !== null && typeof child !== 'boolean') node.append(child);
  return node;
}

export const blankContract = () => ({
  version: 1, id: '', sources: [],
  runtime: { mode: 'native', driver: { entry: '', sha256: '', args: [] } },
  services: [{ id: 'web', port: 4329, memoryMiB: 128, health: { path: '/health', status: 200 } }],
  environment: { required: [], secrets: [] },
  lifecycle: { idleTimeoutMinutes: 5, maxRuntimeMinutes: 15, stopSeconds: 5 },
  routing: { path: '/', cookies: [] },
});

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const json = value => JSON.stringify(value, null, 2) + '\n';
const group = (label, ...content) => element('fieldset', { class: 'stack' }, element('legend', {}, label), content);
const line = (...content) => element('div', { class: 'fields' }, content);
const help = text => element('small', {}, text);
const button = (label, onclick, className) => element('button', { type: 'button', onclick, class: className }, label);
const examples = {
  id: 'hello-web', url: 'https://github.com/example-org/hello', commit: '0123456789abcdef0123456789abcdef01234567',
  entry: 'packaging/hello/server.mjs', sha256: '64 lowercase hex characters',
  port: '4329', containerPort: '8080', memoryMiB: '128', path: '/health', status: '200',
  name: 'DATABASE_PASSWORD', parameter: '/phm/apps/hello-web/DATABASE_PASSWORD',
  idleTimeoutMinutes: '5', maxRuntimeMinutes: '15', stopSeconds: '5',
  archiveSha256: '64 lowercase hex characters', bytes: '80558504', manifestSha256: '64 lowercase hex characters',
};


export function editorForm(draft, callbacks) {
  const root = element('div', { class: 'stack' });
  const status = element('p', { role: 'status', class: 'muted' });
  const mode = draft.mode ?? 'form';
  const value = draft.value;
  const openGroups = draft.openGroups ??= new Set();
  const advanced = (label, ...content) => element('details', { class: 'entry', open: openGroups.has(label),
    ontoggle: event => { if (event.target.open) openGroups.add(label); else openGroups.delete(label); } },
  element('summary', {}, label), element('div', { class: 'stack advanced-content' }, content));
  const controls = new Map();
  const get = path => path.split('.').reduce((parent, key) =>
    parent && typeof parent === 'object' && Object.hasOwn(parent, key) ? parent[key] : undefined, value);
  function invalidParent(path) {
    const parts = path.split('.');
    return parts.slice(0, -1).some((_, index) => {
      const parent = get(parts.slice(0, index + 1).join('.'));
      return parent !== undefined && (/^\d+$/.test(parts[index + 1]) ? !Array.isArray(parent) : !isObject(parent));
    });
  }
  function set(path, valueAtPath) {
    let target = value;
    const parts = path.split('.');
    for (const key of parts.slice(0, -1)) {
      if (!Object.hasOwn(target, key)) target[key] = {};
      target = target[key];
    }
    const key = parts.at(-1);
    if (valueAtPath === undefined) delete target[key];
    else target[key] = valueAtPath;
    if (draft.jsonIssue || draft.formDiverged) draft.formDiverged = true;
    else draft.raw = undefined;
  }
  function error(result) {
    status.textContent = result.message;
    status.className = 'error-text';
    for (const field of root.querySelectorAll('[aria-invalid]')) {
      field.removeAttribute('aria-invalid');
      field.setAttribute('aria-describedby', field.id + '-hint');
    }
    for (const node of root.querySelectorAll('.field-error')) node.remove();
    const path = result.field;
    const target = controls.get(path) ?? [...controls].find(([name]) => path && (name.startsWith(path + '.') || path.startsWith(name + '.')))?.[1];
    if (target) {
      const hint = document.getElementById(target.id + '-hint');
      status.textContent = 'Review the highlighted field.';
      const item = element('small', { class: 'field-error', id: 'field-error' }, hint?.textContent ?? result.message);
      target.setAttribute('aria-invalid', 'true');
      target.setAttribute('aria-describedby', (target.id + '-hint ' + item.id).trim());
      for (let parent = target.closest('details'); parent; parent = parent.parentElement.closest('details')) parent.open = true;
      target.closest('label').append(item);
      target.focus();
    }
  }
  function field(path, label, description, options = {}) {
    const { type = 'text', optional = false, requiredWhen, values, onChange, disabled, min, max,
      placeholder = examples[path.split('.').at(-1)] } = options;
    if (invalidParent(path)) return help(label + ' is inside a value that needs editing in JSON.');
    const current = get(path);
    let control;
    if (values) {
      control = element('select', { disabled },
        !values.includes(current) && element('option', { value: '', selected: true, disabled: true }, 'Choose a value'),
        values.map(item => element('option', { value: item, selected: item === current }, item)));
    } else {
      control = element('input', { type, min, max, placeholder, disabled,
        value: type === 'checkbox' ? undefined : current ?? '', checked: type === 'checkbox' && current === true });
    }
    control.setAttribute('aria-label', label);
    control.id = 'contract-' + path.replaceAll('.', '-');
    control.addEventListener('input', () => {
      const next = type === 'checkbox' ? control.checked
        : control.value === '' && optional ? undefined : type === 'number' && control.value !== '' ? Number(control.value) : control.value;
      set(path, next);
      onChange?.(next);
    });
    controls.set(path, control);
    const hint = help(description);
    hint.id = control.id + '-hint';
    control.setAttribute('aria-describedby', hint.id);
    return element('label', { for: control.id },
      element('span', { class: 'field-label' }, label,
        element('span', { class: 'field-requirement' }, requiredWhen ? 'Required ' + requiredWhen : optional ? 'Optional' : 'Required')),
      control, hint);
  }
  function toggle(label, enabled, onchange) {
    const check = element('input', { type: 'checkbox', checked: enabled, oninput: event => { onchange(event.target.checked); callbacks.render(); } });
    return element('label', {}, check, label);
  }
  function list(path, legend, description, addLabel, newItem, render, limit) {
    const current = get(path);
    if (invalidParent(path) || current !== undefined && !Array.isArray(current)) {
      return group(legend, help('This value needs to be an array. Edit it in JSON to use the form here.'));
    }
    const items = current ?? [];
    const entries = items.map((item, index) => element('div', { class: 'entry stack' },
      render(path + '.' + index, item, index), element('div', {}, button('Remove ' + legend.toLowerCase(), () => {
        set(path, items.filter((_, key) => index !== key)); callbacks.render();
      }))));
    const add = button(addLabel, () => { set(path, [...items, newItem()]); callbacks.render(); });
    add.disabled = items.length >= limit;
    return group(legend, help(description), entries, element('div', {}, add));
  }
  function strings(path, label, description, max, caption = 'Value', placeholder) {
    return list(path, label, description, 'Add ' + caption.toLowerCase(), () => '',
      (entry) => field(entry, caption, 'Enter one value per row.', { placeholder }), max);
  }
  function form() {
    const isDocker = value.runtime?.mode === 'docker';
    const driver = value.runtime?.driver;
    const deploy = value.release?.production;
    const showDriver = value.runtime?.mode === 'native' || driver !== undefined;
    return [
      group('Application identity', line(
        field('id', 'Application ID', 'Names the app in the registry and its URLs. Use up to 63 lowercase letters, digits, or internal hyphens.', { disabled: Boolean(draft.fingerprint) }),
        field('displayName', 'Display name', 'Optional name for the production launchers and Console. The application ID is used as a fallback.', { optional: true }),
        field('version', 'Contract version', 'PHM currently supports version 1.', { type: 'number' }))),
      list('sources', 'Source repository', 'Pin up to 8 repositories. Supply at least one without a local runtime entry. The first pin identifies the release source.',
        'Add source repository', () => ({ url: '', commit: '' }), path => line(
          field(path + '.url', 'HTTPS repository URL', 'Where the source lives. Use HTTPS without credentials, a query, or a fragment.', { requiredWhen: 'for each source' }),
          field(path + '.commit', 'Pinned Git commit', 'Identifies the exact source version. Copy the full commit SHA from GitHub or run git rev-parse HEAD in the reviewed checkout.', { requiredWhen: 'for each source' })), 8),
      group('Runtime', field('runtime.mode', 'Runtime mode', 'Native runs reviewed JavaScript as your user. Docker runs a pinned image.',
        { values: ['native', 'docker'], onChange: () => callbacks.render() }),
      isDocker && isObject(value.runtime) && toggle('Use a reviewed local Docker driver', driver !== undefined, checked =>
        set('runtime.driver', checked ? { entry: '', sha256: '', args: [] } : undefined)),
      showDriver && line(
        field('runtime.driver.entry', 'Workspace entry path', 'JavaScript file PHM runs from the workspace. Use a relative path without parent directories.', { requiredWhen: 'for a local entry' }),
        field('runtime.driver.sha256', 'Entry SHA-256', 'SHA-256 verifies the reviewed file. Enter 64 lowercase hex characters without a prefix, or calculate it below.', { requiredWhen: 'for a local entry' })),
      showDriver && !invalidParent('runtime.driver.entry') && element('div', {}, button('Calculate entry digest', async () => {
        try {
          const result = await callbacks.entry(get('runtime.driver.entry'));
          set('runtime.driver.sha256', result.sha256);
          callbacks.render();
          callbacks.notice('Entry digest calculated.');
        } catch (failure) { error(failure); }
      })),
      showDriver && advanced('Startup arguments',
        strings('runtime.driver.args', 'Entry arguments', 'Optional values passed directly to the entry file in order. Enter up to 16 strings of 512 characters each.', 16, 'Argument', '--mode'))),
      list('services', 'Service', 'A service is a running component, such as a web server or API. The first handles requests and needs a local port and health check. Native and managed production support one service.',
        'Add service', () => ({ id: '', memoryMiB: 128 }), (path, item, index) => element('div', { class: 'stack' },
          line(field(path + '.id', 'Service ID', 'Distinguishes this component. Use a unique lowercase ID such as web or api.', { placeholder: 'web' }),
            field(path + '.memoryMiB', 'Memory limit (MiB)', 'Limits memory during execution. Use 16–896 locally, or at most 256 in managed production.', { type: 'number', min: 16, max: 896 }),
            field(path + '.port', 'Local port', 'Port clients use on this computer. Choose an available TCP port from 1024 to 65535.', { type: 'number', min: 1024,
              max: 65535, optional: index > 0, requiredWhen: index === 0 ? 'for the first service' : undefined }),
            isDocker && field(path + '.containerPort', 'Container port', 'Port the app listens on inside Docker. Use 1024–65535. Defaults to the local port.', { type: 'number', min: 1024, max: 65535, optional: true }),
            (isDocker || item?.image !== undefined) && field(path + '.image', 'Pinned Docker image', 'An immutable image ID fixes the build PHM runs. Use sha256:<64 hex> or a repository pinned by digest. Run docker image inspect --format "{{.Id}}" IMAGE for a local ID.',
              { optional: !isDocker, requiredWhen: isDocker ? 'for Docker' : undefined, placeholder: 'sha256:<64 lowercase hex characters>' })),
          (index === 0 || item?.health) && line(
            field(path + '.health.path', 'Health check path', 'PHM sends GET requests here until the app reports ready. Use an absolute path like /health.',
              { requiredWhen: 'when health is configured' }),
            field(path + '.health.status', 'Expected HTTP status', 'The exact HTTP code that means ready. Typical values are 200 and 204. Use 200–599.',
              { type: 'number', min: 200, max: 599, requiredWhen: 'when health is configured' })),
          index > 0 && isObject(item) && toggle('Configure health check', Boolean(item?.health), checked =>
            set(path + '.health', checked ? { path: '/health', status: 200 } : undefined)),
          isDocker && isObject(item) && toggle('Set container arguments', item.args !== undefined, checked =>
            set(path + '.args', checked ? [] : undefined)),
          item?.args !== undefined && advanced('Container startup arguments for service ' + (index + 1),
            strings(path + '.args', 'Container arguments', 'PHM passes up to 24 arguments directly to the image entrypoint. Omit this list to use image defaults.', 24, 'Argument', '--workers=2'))), 8),
      advanced('Environment and secret references',
        strings('environment.required', 'Required settings', 'Up to 16 distinct uppercase names. Reserve credentials for secret references. Local values are set after registration.', 16, 'Name', 'APP_MODE'),
        list('environment.secrets', 'Secret reference', 'A reference names a secret without storing its value in the contract. Use up to 16. Save the value separately in a private file or AWS Parameter Store.', 'Add secret reference',
          () => ({ name: '', parameter: '/phm/apps/' + value.id + '/', local: false }), (path, item) => line(
            field(path + '.name', 'Secret variable name', 'Uppercase variable name used by the application.', { requiredWhen: 'for each secret', onChange: name => {
              const prefix = '/phm/apps/' + value.id + '/';
              const parameter = controls.get(path + '.parameter');
              if (parameter && (item.parameter === undefined || typeof item.parameter === 'string' && item.parameter.startsWith('/phm/apps/'))) {
                set(path + '.parameter', prefix + name);
                parameter.value = prefix + name;
              }
            } }),
            field(path + '.parameter', 'SecureString reference', 'AWS Parameter Store path. It must match /phm/apps/<application-id>/<VARIABLE>. PHM fills it from the variable name.', { requiredWhen: 'for each secret' }),
            field(path + '.local', 'Enable local secret file', 'Allow the local runtime to read this reference from an owner-only file. Off by default.', { type: 'checkbox', optional: true })), 16)),
      advanced('Lifecycle and routing', line(
        field('lifecycle.idleTimeoutMinutes', 'Idle timeout (minutes)', 'Stops an idle session after 1–20 minutes. Must fit within maximum runtime.', { type: 'number', min: 1, max: 20 }),
        field('lifecycle.maxRuntimeMinutes', 'Maximum runtime (minutes)', 'Hard limit of 1–60 minutes for native and managed AWS sessions.', { type: 'number', min: 1, max: 60 }),
        field('lifecycle.stopSeconds', 'Graceful stop (seconds)', 'Time to exit gracefully before forced shutdown. Use 1–30 seconds.', { type: 'number', min: 1, max: 30 }),
        field('routing.path', 'Application path', 'Base URL path. Choose / locally or /app for managed production.', { values: ['/', '/app'] })),
      strings('routing.cookies', 'Forwarded cookies', 'Up to 8 unique names. Releases with visitor access require __Host- names.', 8, 'Cookie name', '__Host-hello_session'),
      callbacks.showProduction && toggle('Cache reviewed public assets', value.routing?.browserCache !== undefined, checked =>
        set('routing.browserCache', checked ? { maxAgeSeconds: 300, paths: [] } : undefined)),
      value.routing?.browserCache && group('Public assets',
        field('routing.browserCache.maxAgeSeconds', 'Browser cache lifetime (seconds)', 'Use 1–3,600 seconds.', { type: 'number', min: 1, max: 3600 }),
        strings('routing.browserCache.paths', 'Reviewed public asset paths', 'Use exact /app paths for public CSS, JavaScript, or fonts.', 32, 'Asset path', '/app/assets/site.a1b2c3.css'))),
      callbacks.showProduction && (isDocker || value.release !== undefined) && advanced('Production archive and settings',
        toggle('Include archive metadata', value.release !== undefined, checked =>
          set('release', checked ? { archiveSha256: '', bytes: '' } : undefined)),
        value.release && line(
          field('release.archiveSha256', 'Archive SHA-256', 'Fingerprint of the compressed archive. Enter 64 lowercase hex characters without a prefix or calculate it below.', { requiredWhen: 'with an archive' }),
          field('release.bytes', 'Compressed archive size (bytes)', 'Exact compressed length in bytes. Use 1–536870912 or calculate it below.',
            { type: 'number', min: 1, max: 536870912, requiredWhen: 'with an archive' })),
        isObject(value.release) && toggle('Include managed Docker profile', deploy !== undefined, checked =>
          set('release.production', checked ? { manifestSha256: '', settings: {} } : undefined)),
        isObject(deploy) && group('Managed networking',
          help('Isolated is the default. Outbound permits TCP only to the named hosts and ports. Private and host addresses remain blocked.'),
          toggle('Allow approved outbound connections', deploy.network?.mode === 'outbound', checked =>
            set('release.production.network', checked ? { mode: 'outbound', destinations: [] } : undefined)),
          deploy.network?.mode === 'outbound' && list('release.production.network.destinations', 'Destination',
            'For example, api.example.com on 443. For MongoDB Atlas, use the SRV hostname and port 27017, with mongodb as the DNS service.',
            'Add destination', () => ({ host: '', port: 443 }), path => line(
              field(path + '.host', 'Destination DNS name', 'Enter the lowercase hostname without a URL scheme or wildcard.', { placeholder: 'api.example.com' }),
              field(path + '.port', 'TCP port', 'Enter the destination port. DNS port 53 and the app’s listener port are reserved.',
                { type: 'number', min: 1, max: 65535, placeholder: '443' }),
              field(path + '.srv', 'DNS service', 'Leave blank for HTTPS. Enter mongodb for MongoDB SRV discovery.',
                { optional: true, placeholder: 'mongodb' })), 8)),
        isObject(deploy) && toggle('Mount persistent data at /var/lib/phm-data', deploy.storage?.persistent === true,
          checked => set('release.production.storage', checked ? { persistent: true } : undefined)),
        deploy && field('release.production.manifestSha256', 'OCI manifest SHA-256', 'Fingerprint of the image inside the archive. Use 64 lowercase hex characters without a prefix, or calculate it below.', { requiredWhen: 'for AWS publication' }),
        deploy && line((Array.isArray(value.environment?.required) ? value.environment.required : []).filter(name => typeof name === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(name)).map(name =>
          field('release.production.settings.' + name, 'Production value for ' + name, 'Ordinary setting used by the production app. Use 1–512 characters and store credentials as secret references.', { requiredWhen: 'for AWS publication', placeholder: 'demo' }))),
        element('div', { class: 'stack' }, (() => {
          const archive = element('input', { value: draft.archive ?? '', placeholder: 'artifacts/hello.tar.gz', autocomplete: 'off',
            oninput: event => { draft.archive = event.target.value; } });
          return [
            element('label', {}, 'Workspace archive path', archive, help('Optional. Supply a reviewed Docker export to fill in the metadata.')),
            element('div', {}, button('Verify archive and fill metadata', async event => {
              event.target.disabled = true;
              try {
                const result = await callbacks.archiveMetadata(archive.value, value);
                set('services', result.services);
                set('release', result.release);
                callbacks.render();
                callbacks.notice('Archive verified. Save and approve these metadata fields.');
              } catch (failure) { error(failure); }
              finally { event.target.disabled = false; }
            })),
          ];
        })()),
        help('Choose visitor access at publication. A legacy public deployment block takes precedence.')),
    ];
  }

  const editor = element('textarea', { class: 'mono editor-json', spellcheck: 'false', 'aria-label': 'Contract JSON' });
  function parseDraft(raw) {
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw new Error('The JSON draft is incomplete or malformed. Check its syntax.'); }
    if (!isObject(parsed)) throw new Error('The JSON draft must have a contract object at the root.');
    return parsed;
  }
  if (mode === 'json') {
    editor.value = draft.raw ?? json(value);
    editor.addEventListener('input', () => {
      draft.raw = editor.value;
      try { parseDraft(draft.raw); draft.jsonIssue = undefined; }
      catch (failure) { draft.jsonIssue = failure.message; }
    });
  }
  const getValue = () => mode === 'json' ? parseDraft(editor.value) : value;
  const file = element('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Import JSON contract',
    onchange: async () => {
      const selected = file.files[0];
      if (!selected) return;
      try {
        if (selected.size > 64 * 1024) throw new Error('Select a JSON contract up to 64 KiB.');
        const raw = await selected.text();
        let parsed;
        let issue;
        try { parsed = parseDraft(raw); } catch (failure) { issue = failure.message; }
        callbacks.import(parsed, raw, issue);
      } catch (failure) { error(failure); }
    } });
  const toolbar = element('div', { class: 'actions' },
    button(mode === 'form' ? 'Preview and edit JSON' : 'Switch to form', () => {
      if (mode === 'json') {
        try {
          const parsed = getValue();
          if (!draft.formDiverged) draft.value = parsed;
          draft.jsonIssue = undefined;
        } catch (failure) { draft.jsonIssue = failure.message; }
      }
      draft.mode = mode === 'form' ? 'json' : 'form';
      callbacks.render();
    }),
    button('Export JSON', () => {
      try {
        const contract = getValue();
        const blob = new Blob([mode === 'json' ? editor.value : json(contract)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = element('a', { href: url, download: /^[a-z0-9-]+$/.test(contract?.id) ? contract.id + '.json' : 'contract.json' });
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (failure) { error(failure); }
    }),
    button('Validate', async () => {
      try {
        await callbacks.validate(getValue());
        status.textContent = 'Contract passed the PHM validator.';
        status.className = 'muted';
      } catch (failure) { error(failure); }
    }),
    button(draft.fingerprint ? 'Save changes' : 'Register application', async event => {
      event.target.disabled = true;
      try {
        if (mode === 'form' && (draft.jsonIssue || draft.formDiverged)) {
          throw new Error('Choose which draft to keep before saving.');
        }
        await callbacks.save(getValue(), mode === 'json' ? editor.value : undefined);
      } catch (failure) { error(failure); }
      finally { event.target.disabled = false; }
    }, 'primary'));
  root.append(element('div', { class: 'panel stack' },
    element('label', {}, 'Import JSON contract', file, help('Import as a new draft. Open a registered application to edit its saved version.')),
    toolbar,
    (draft.jsonIssue || draft.formDiverged) && element('div', { class: 'entry', role: 'status' },
      draft.jsonIssue && element('p', { class: 'error-text' }, draft.jsonIssue + ' The raw text is kept in the JSON editor.'),
      draft.formDiverged ? element('p', {}, 'The form and JSON both have unsaved changes. Choose which draft to continue editing.')
        : mode === 'form' && element('p', {}, 'The form shows the last parsed contract object.'),
      (draft.formDiverged || draft.jsonIssue) && element('div', { class: 'actions' },
        button('Use form draft as JSON', () => {
          draft.raw = undefined;
          draft.jsonIssue = undefined;
          draft.formDiverged = false;
          draft.mode = 'json';
          callbacks.render();
        }),
        !draft.jsonIssue && button('Use JSON draft in form', () => {
          draft.value = parseDraft(draft.raw);
          draft.formDiverged = false;
          draft.mode = 'form';
          callbacks.render();
        }))),
    status));
  if (mode === 'json') root.append(element('div', { class: 'panel' }, editor));
  else root.append(element('div', { class: 'panel stack' }, form()));
  return root;
}
