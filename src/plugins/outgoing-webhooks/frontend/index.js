import { defaultMapping, fields, parseMapping, payload } from '../profile';

const endpoint = '/api/plugins/outgoing-webhooks/';
const sample = {
  meeting_key: 'еженедельный-синк:2026-12-01',
  meeting_name: 'Еженедельный синк',
  created_at: '2026-11-30T21:00:00Z',
  summary: 'Текст резюме встречи',
  model: 'glm-5.4',
};
const deliveries = new Map();

function node(tag, text) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  return element;
}

function status() {
  const element = node('p');
  element.setAttribute('role', 'status');
  return element;
}

function field(title, type, maxLength, autocomplete) {
  const label = node('label', title);
  const input = node('input');
  Object.assign(input, { type, maxLength, autocomplete });
  label.append(input);
  return { label, input };
}

function button(text, type = 'button') {
  return Object.assign(node('button', text), { type });
}

export async function mountSettings({ element, api, signal }) {
  const config = await api(endpoint + 'connection', 'GET', undefined, signal);
  if (signal.aborted) return;

  const form = node('form');
  form.className = 'settings-form';
  const url = field('Webhook URL', 'url', 2048, 'url');
  const token = field('X-API-Key token', 'password', 4096, 'new-password');
  const tokenStatus = node('p');
  tokenStatus.className = 'muted';
  let saved = config;
  const table = node('table');
  const header = table.createTHead().insertRow();
  for (const title of ['Meeting Assistant field', 'JSON key', '']) header.append(node('th', title));
  const rows = table.createTBody();
  const add = button('Add field');
  const reset = button('Reset to profile');
  const save = button('Save webhook', 'submit');
  const preview = node('pre');
  preview.style.whiteSpace = 'pre-wrap';
  preview.style.overflowWrap = 'anywhere';
  const feedback = status();

  function mapping() {
    return Array.from(rows.rows, row => ({
      field: row.querySelector('select').value,
      key: row.querySelector('input').value,
    }));
  }

  function update() {
    const valid = parseMapping(mapping());
    url.input.required = !saved.hasToken;
    url.input.placeholder = saved.destination || '';
    const unchangedUrl = url.input.value === saved.url;
    tokenStatus.textContent = saved.hasToken ? 'Token saved.' : 'No token saved.';
    token.input.required = !saved.hasToken || !unchangedUrl;
    for (const [index, row] of Array.from(rows.rows).entries()) {
      row.querySelector('select').setAttribute('aria-label', 'Meeting Assistant field ' + (index + 1));
      row.querySelector('input').setAttribute('aria-label', 'JSON key ' + (index + 1));
      row.querySelector('button').setAttribute('aria-label', 'Remove field ' + (index + 1));
    }
    preview.textContent = valid ? JSON.stringify(payload(valid, sample), null, 2) : 'Enter at least one field with a unique JSON key.';
    add.disabled = rows.rows.length >= Object.keys(fields).length;
    save.disabled = !valid;
  }

  function appendRow(value) {
    const row = rows.insertRow();
    const source = node('select');
    for (const [key, title] of Object.entries(fields))
      source.append(Object.assign(node('option', title), { value: key }));
    source.value = value.field;
    const key = Object.assign(node('input'), { value: value.key, maxLength: 100, required: true });
    const remove = button('Remove');
    remove.addEventListener('click', () => { row.remove(); update(); }, { signal });
    row.insertCell().append(source);
    row.insertCell().append(key);
    row.insertCell().append(remove);
  }

  function loadRows(values) {
    rows.replaceChildren();
    values.forEach(appendRow);
    update();
  }

  add.addEventListener('click', () => {
    const current = mapping();
    const field = Object.keys(fields).find(value => !current.some(row => row.field === value));
    appendRow({ field, key: field });
    update();
    rows.lastElementChild.querySelector('select').focus();
  }, { signal });
  reset.addEventListener('click', () => loadRows(defaultMapping), { signal });
  form.addEventListener('input', update, { signal });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    const controls = Array.from(form.elements);
    controls.forEach(control => { control.disabled = true; });
    feedback.textContent = '';
    try {
      const result = await api(endpoint + 'connection', 'PUT', {
        url: url.input.value, connectionVersion: saved.connectionVersion, token: token.input.value, mapping: mapping(),
      }, signal);
      if (signal.aborted) return;
      feedback.className = result.valid ? 'muted' : 'error';
      feedback.textContent = result.valid ? 'Webhook settings saved.' : result.message;
      if (result.valid) {
        saved = result;
        url.input.value = saved.url;
        token.input.value = '';
      }
    } catch (error) {
      if (!signal.aborted) {
        feedback.className = 'error';
        feedback.textContent = error.message;
      }
    } finally {
      if (!signal.aborted) {
        controls.forEach(control => { control.disabled = false; });
        update();
      }
    }
  }, { signal });

  url.input.value = saved.url;
  loadRows(saved.mapping);
  const actions = node('div');
  actions.className = 'actions';
  actions.append(add, reset);
  const tableContainer = node('div');
  tableContainer.style.overflowX = 'auto';
  tableContainer.append(table);
  form.append(node('h4', 'Meeting summary → n8n'), url.label, token.label, tokenStatus, tableContainer, actions,
    node('h4', 'JSON preview with sample data'), preview, save, feedback);
  element.append(form);
}

export function mount({ element, meetingId, api, signal }) {
  const send = button('Send to n8n');
  const retry = button('Send again');
  const feedback = status();
  const query = '?meetingId=' + encodeURIComponent(meetingId);
  const destination = node('p');
  destination.className = 'muted';
  let formVersion, confirmation, timer, reading = false;
  let poll = () => void refresh();
  send.disabled = true;
  retry.hidden = true;
  element.append(destination, send, ' ', retry, feedback);

  function report(message = '', error = false) {
    feedback.className = error ? 'error' : 'muted';
    feedback.textContent = message;
  }

  async function refresh(message, error, outcome) {
    reading = true;
    clearTimeout(timer);
    try {
      const delivery = await api(endpoint + 'status' + query, 'GET', undefined, signal);
      if (signal.aborted) return;
      formVersion = delivery.formVersion;
      destination.textContent = delivery.destination ? 'Destination: ' + delivery.destination : '';
      confirmation = delivery.status === 'unconfirmed' ? delivery.confirmation : undefined;
      send.hidden = Boolean(confirmation);
      retry.hidden = !confirmation;
      retry.disabled = !confirmation || !formVersion;
      send.disabled = !formVersion || delivery.status !== 'ready';
      if (delivery.status === 'sending') {
        report('Sending summary…');
        poll = () => void refresh(message, error, outcome);
        if (!document.hidden) timer = setTimeout(() => { if (!document.hidden) poll(); }, 1000);
      } else {
        poll = () => void refresh();
        const detail = outcome === 'unconfirmed' && confirmation ? message : delivery.message || message;
        report(detail, Boolean(delivery.message) || error);
      }
    } catch (failure) {
      if (!signal.aborted) report(failure.message, true);
    } finally {
      reading = false;
    }
  }

  async function show(delivery) {
    send.disabled = true;
    retry.disabled = true;
    report('Sending summary…');
    try {
      const result = await delivery;
      if (!signal.aborted) await refresh(result.message, !result.sent, result.status);
    } catch (error) {
      if (!signal.aborted) await refresh(error instanceof TypeError || error instanceof SyntaxError
        ? "Could not read the app's response."
        : error.message, true);
    }
  }

  function start(action, body) {
    if (signal.aborted || deliveries.has(meetingId)) return;
    const delivery = api(endpoint + action + query, 'POST', body)
      .finally(() => deliveries.delete(meetingId));
    deliveries.set(meetingId, delivery);
    void show(delivery);
  }

  send.addEventListener('click', () => start('send', { formVersion }), { signal });
  retry.addEventListener('click', () => {
    if (confirmation && window.confirm('The previous request may have started the n8n workflow. Sending again may publish this summary twice. Send again?'))
      start('send-again', { formVersion, confirmRetry: true, confirmation });
  }, { signal });
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else if (!reading && !deliveries.has(meetingId)) poll();
  }, { signal });
  const pending = deliveries.get(meetingId);
  if (pending) void show(pending);
  else if (!document.hidden) poll();
}
