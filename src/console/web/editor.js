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

const json = value => JSON.stringify(value, null, 2) + '\n';
const group = (label, ...content) => element('fieldset', { class: 'stack' }, element('legend', {}, label), content);
const line = (...content) => element('div', { class: 'fields' }, content);
const help = text => element('small', {}, text);
const button = (label, onclick, className) => element('button', { type: 'button', onclick, class: className }, label);

export function editorForm(draft, callbacks) {
  const root = element('div', { class: 'stack' });
  const status = element('p', { role: 'status', class: 'muted' });
  const mode = draft.mode ?? 'form';
  const value = draft.value && typeof draft.value === 'object' && !Array.isArray(draft.value) ? draft.value : blankContract();
  const controls = new Map();
  function get(path) {
    return path.split('.').reduce((parent, key) => parent?.[key], value);
  }
  function set(path, valueAtPath) {
    let object = value;
    const parts = path.split('.');
    for (const key of parts.slice(0, -1)) object = object[key] ??= {};
    const key = parts.at(-1);
    if (valueAtPath === undefined) delete object[key];
    else object[key] = valueAtPath;
    draft.value = value;
    draft.raw = undefined;
  }
  function error(result) {
    status.textContent = result.message;
    status.className = 'error-text';
    for (const field of root.querySelectorAll('[aria-invalid]')) field.removeAttribute('aria-invalid');
    for (const node of root.querySelectorAll('.field-error')) node.remove();
    const path = result.field;
    const target = controls.get(path) ?? [...controls].find(([name]) => path && (name.startsWith(path + '.') || path.startsWith(name + '.')))?.[1];
    if (target) {
      const item = element('small', { class: 'field-error', id: 'field-error' }, result.message);
      target.setAttribute('aria-invalid', 'true');
      target.setAttribute('aria-describedby', item.id);
      target.closest('label').append(item);
      target.focus();
    }
  }
  function field(path, label, description, options = {}) {
    const { type = 'text', optional = false, values, onChange, disabled, min, max, placeholder } = options;
    const current = get(path);
    let control;
    if (values) {
      control = element('select', { disabled },
        values.map(item => element('option', { value: item, selected: item === current }, item)));
    } else {
      control = element('input', { type, min, max, placeholder, disabled,
        value: type === 'checkbox' ? undefined : current ?? '', checked: type === 'checkbox' && current });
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
    const hint = help(description + (optional ? ' Optional.' : ''));
    hint.id = control.id + '-hint';
    control.setAttribute('aria-describedby', hint.id);
    return element('label', { for: control.id }, label, control, hint);
  }
  function toggle(label, enabled, onchange) {
    const check = element('input', { type: 'checkbox', checked: enabled, oninput: event => { onchange(event.target.checked); callbacks.render(); } });
    return element('label', {}, check, label);
  }
  function list(path, legend, description, addLabel, newItem, render, limit) {
    const items = Array.isArray(get(path)) ? get(path) : [];
    const entries = items.map((item, index) => element('div', { class: 'entry stack' },
      render(path + '.' + index, item, index), element('div', {}, button('Remove ' + legend.toLowerCase(), () => {
        set(path, items.filter((_, key) => index !== key)); callbacks.render();
      }))));
    const add = button(addLabel, () => { set(path, [...items, newItem()]); callbacks.render(); });
    add.disabled = items.length >= limit;
    return group(legend, help(description), entries, element('div', {}, add));
  }
  function strings(path, label, description, max, caption = 'Value') {
    return list(path, label, description, 'Add ' + caption.toLowerCase(), () => '',
      (entry) => field(entry, caption, 'Enter one value.'), max);
  }
  function form() {
    const isDocker = value.runtime?.mode === 'docker';
    const driver = value.runtime?.driver;
    const deploy = value.release?.production;
    return [
      group('Application identity', line(
        field('id', 'Application ID', 'Required. Lowercase letters, digits, and hyphens. Example hello.', { disabled: Boolean(draft.fingerprint) }),
        field('version', 'Contract version', 'PHM currently supports version 1.', { type: 'number', disabled: true }))),
      list('sources', 'Source repository', 'Up to 8 pinned repositories. At least one is required for a driver-free Docker contract. The first is the production source.',
        'Add source repository', () => ({ url: '', commit: '' }), path => line(
          field(path + '.url', 'HTTPS repository URL', 'Required for each source. Example https://github.com/example-org/hello.'),
          field(path + '.commit', 'Pinned Git commit', 'Required. Enter the full 40-character lowercase commit.')), 8),
      group('Runtime', field('runtime.mode', 'Runtime mode', 'Native runs reviewed JavaScript as your user. Docker runs a pinned image.',
        { values: ['native', 'docker'], onChange: mode => {
          if (mode === 'native') {
            set('runtime.driver', driver ?? { entry: '', sha256: '', args: [] });
            set('release', undefined);
          } else if (!driver?.entry) set('runtime.driver', undefined);
          callbacks.render();
        } }),
      isDocker && toggle('Use a reviewed local Docker driver', Boolean(driver), checked =>
        set('runtime.driver', checked ? { entry: '', sha256: '', args: [] } : undefined)),
      driver && line(
        field('runtime.driver.entry', 'Workspace entry path', 'Required for a driver. Example packaging/hello/server.mjs.'),
        field('runtime.driver.sha256', 'Entry SHA-256', 'Required. A 64-character lowercase digest without a prefix.')),
      driver && element('div', {}, button('Calculate entry digest', async () => {
        try {
          const result = await callbacks.entry(driver.entry);
          set('runtime.driver.sha256', result.sha256);
          callbacks.render();
          callbacks.notice('Entry digest calculated.');
        } catch (failure) { error(failure); }
      })),
      driver && strings('runtime.driver.args', 'Entry arguments', 'Up to 16 arguments. Values are passed directly to Node in this order.', 16, 'Argument')),
      list('services', 'Service', 'The first service receives requests and requires a port and health check. Native and managed production use one service.',
        'Add service', () => ({ id: '', memoryMiB: 128 }), (path, item, index) => element('div', { class: 'stack' },
          line(field(path + '.id', 'Service ID', 'Required. Use a unique lowercase ID, such as web.'),
            field(path + '.memoryMiB', 'Memory limit (MiB)', 'Required. 16–896 locally, up to 256 in managed production.', { type: 'number', min: 16, max: 896 }),
            field(path + '.port', 'Local port', '1024–65535. Required for the first service.', { type: 'number', min: 1024, max: 65535, optional: index > 0 }),
            isDocker && field(path + '.containerPort', 'Container port', '1024–65535. Defaults to the local port.', { type: 'number', min: 1024, max: 65535, optional: true }),
            (isDocker || item?.image !== undefined) && field(path + '.image', 'Pinned Docker image', 'Use sha256:… or registry/repository@sha256:…. Production uses a local image ID.', { optional: isDocker })),
          (index === 0 || item?.health) && line(
            field(path + '.health.path', 'Health check path', 'Required for the first service. Example /health.'),
            field(path + '.health.status', 'Expected HTTP status', 'Required when health is configured. 200–599.', { type: 'number', min: 200, max: 599 })),
          index > 0 && toggle('Configure health check', Boolean(item?.health), checked =>
            set(path + '.health', checked ? { path: '/health', status: 200 } : undefined)),
          isDocker && toggle('Set container arguments', Array.isArray(item?.args), checked =>
            set(path + '.args', checked ? [] : undefined)),
          Array.isArray(item?.args) && strings(path + '.args', 'Container arguments', 'Up to 24 arguments. Leave this field disabled to use image defaults.', 24, 'Argument')), 8),
      group('Environment',
        strings('environment.required', 'Required settings', 'Up to 16 distinct uppercase names. Reserve credentials for secret references. Local values are set after registration.', 16, 'Name'),
        list('environment.secrets', 'Secret reference', 'Up to 16. Values live in owner-only local files or AWS SecureString parameters.', 'Add secret reference',
          () => ({ name: '', parameter: '/phm/apps/' + value.id + '/', local: false }), (path, item) => line(
            field(path + '.name', 'Secret variable name', 'Required uppercase name. Example DATABASE_PASSWORD.', { onChange: name => {
              const prefix = '/phm/apps/' + value.id + '/';
              const parameter = controls.get(path + '.parameter');
              if (!item.parameter || item.parameter.startsWith('/phm/apps/')) {
                set(path + '.parameter', prefix + name);
                parameter.value = prefix + name;
              }
            } }),
            field(path + '.parameter', 'SecureString reference', 'Required. Must match /phm/apps/<application-id>/<VARIABLE>.'),
            field(path + '.local', 'Enable local secret file', 'Off by default. On makes this reference available to the local runtime.', { type: 'checkbox' })), 16)),
      group('Lifecycle and routing', line(
        field('lifecycle.idleTimeoutMinutes', 'Idle timeout (minutes)', 'Required. 1–20, at most the maximum runtime.', { type: 'number', min: 1, max: 20 }),
        field('lifecycle.maxRuntimeMinutes', 'Maximum runtime (minutes)', 'Required. 1–60.', { type: 'number', min: 1, max: 60 }),
        field('lifecycle.stopSeconds', 'Graceful stop (seconds)', 'Required. 1–30.', { type: 'number', min: 1, max: 30 }),
        field('routing.path', 'Application path', 'Use /app for production.', { values: ['/', '/app'] })),
      strings('routing.cookies', 'Forwarded cookies', 'Up to 8 unique names. Releases with visitor access require __Host- names.', 8, 'Cookie name')),
      isDocker && group('Production release',
        toggle('Include archive metadata', Boolean(value.release), checked =>
          set('release', checked ? { archiveSha256: '', bytes: '' } : undefined)),
        value.release && line(
          field('release.archiveSha256', 'Archive SHA-256', '64 lowercase hexadecimal characters.'),
          field('release.bytes', 'Compressed archive size (bytes)', '1–536870912. Deployment can calculate the size.', { type: 'number', min: 1, max: 536870912 })),
        value.release && toggle('Include managed Docker profile', Boolean(deploy), checked =>
          set('release.production', checked ? { manifestSha256: '', settings: {} } : undefined)),
        deploy && field('release.production.manifestSha256', 'OCI manifest SHA-256', '64 lowercase hexadecimal characters, without sha256:. Deployment can calculate it.'),
        deploy && line((value.environment?.required ?? []).filter(name => /^[A-Z_][A-Z0-9_]*$/.test(name)).map(name =>
          field('release.production.settings.' + name, 'Production value for ' + name, 'Required ordinary setting. 1–512 characters. Use secret references for credentials.'))),
        element('div', { class: 'stack' }, (() => {
          const archive = element('input', { placeholder: 'artifacts/hello.tar.gz', autocomplete: 'off' });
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
  if (mode === 'json') {
    editor.value = draft.raw ?? json(draft.value);
    editor.addEventListener('input', () => { draft.raw = editor.value; });
  }
  const getValue = () => mode === 'json' ? JSON.parse(editor.value) : value;
  const file = element('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Import JSON contract',
    onchange: async () => {
      const selected = file.files[0];
      if (!selected) return;
      try {
        if (selected.size > 64 * 1024) throw new Error('Select a JSON contract up to 64 KiB.');
        const raw = await selected.text();
        callbacks.import(JSON.parse(raw), raw);
      } catch (failure) { error(failure); }
    } });
  const toolbar = element('div', { class: 'actions' },
    button(mode === 'form' ? 'Preview and edit JSON' : 'Switch to form', () => {
      try {
        draft.value = getValue();
        if (mode === 'json' && (!draft.value || Array.isArray(draft.value) || typeof draft.value !== 'object')) {
          throw new Error('The contract must be a JSON object.');
        }
        if (mode === 'json') {
          callbacks.validate(draft.value).then(() => {
            draft.mode = 'form';
            callbacks.render();
          }).catch(error);
        } else {
          draft.mode = 'json';
          callbacks.render();
        }
      } catch (failure) { error(failure); }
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
      try { await callbacks.save(getValue(), mode === 'json' ? editor.value : undefined); } catch (failure) { error(failure); }
      finally { event.target.disabled = false; }
    }, 'primary'));
  root.append(element('div', { class: 'panel stack' },
    element('label', {}, 'Import JSON contract', file, help('Import as a new draft. Open a registered application to edit its saved version.')),
    toolbar, status));
  if (mode === 'json') root.append(element('div', { class: 'panel' }, editor));
  else root.append(element('div', { class: 'panel stack' }, form()));
  return root;
}
