import { calendarRange } from './range.js';

export function node(tag, text = '', className = '') {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    return element;
}

export function button(text, click, secondary = false) {
    const element = node('button', text, secondary ? 'secondary' : '');
    element.type = 'button';
    element.onclick = click;
    return element;
}

export function field(text, control) {
    const label = node('label', text);
    label.append(control);
    return label;
}

export function names(statuses) {
    const seen = new Set(), duplicate = new Set();
    for (const { name } of statuses) {
        if (seen.has(name)) duplicate.add(name);
        seen.add(name);
    }
    return new Map(statuses.map(({ id, name, source }) => {
        const label = name + (duplicate.has(name) ? ' (' + id + ')' : '');
        const sourceLabel = { historical: 'Historical', observed: 'Observed only', saved: 'Saved' }[source];
        return [id, sourceLabel ? label + ' · ' + sourceLabel : label];
    }));
}

export function statusGroup(title, labels, selected, change) {
    const group = node('fieldset');
    const legend = node('legend', title);
    const count = node('span', '', 'muted');
    const options = [...labels].map(([id, name]) => ({ id, name }));
    const list = checkboxList(options, selected, change, count);
    list.className = 'status-list';
    legend.append(count);
    group.append(legend, list);
    return group;
}

export function checkboxList(options, selected, change, count, { all = false, exclusions = false } = {}) {
    const list = node('div');
    const values = new Set(selected);
    function row(name, checked, swatch) {
        const label = node('label');
        const box = node('input');
        box.type = 'checkbox';
        box.checked = checked;
        label.append(box);
        if (swatch) label.append(swatch);
        label.append(node('span', name));
        list.append(label);
        return box;
    }
    const selectAll = all && row('All', false);
    const clear = exclusions && button('Clear exclusions', () => select(false), true);
    if (clear) list.append(clear);
    const boxes = options.map(({ id, name, color, rank }) => {
        let swatch;
        if (rank) swatch = node('span', '', 'percentile-swatch rank-' + rank);
        if (color) {
            swatch = node('span', '', 'priority-swatch');
            swatch.style.backgroundColor = color;
        }
        const box = row(name, values.has(id), swatch);
        box.onchange = () => {
            if (box.checked) values.add(id);
            else values.delete(id);
            update();
            change([...values]);
        };
        return box;
    });
    function update() {
        count.textContent = values.size + ' of ' + options.length;
        if (clear) clear.disabled = !values.size;
        if (selectAll) {
            selectAll.checked = options.length > 0 && values.size === options.length;
            selectAll.indeterminate = values.size > 0 && !selectAll.checked;
            selectAll.disabled = !options.length;
        }
    }
    function select(checked) {
        values.clear();
        options.forEach(({ id }, index) => {
            boxes[index].checked = checked;
            if (checked) values.add(id);
        });
        update();
        change([...values]);
    }
    if (selectAll) selectAll.onchange = () => select(selectAll.checked);
    update();
    return list;
}

const presets = [
    ['last-30-days', 'Last 30 days'], ['last-3-months', 'Last 3 months'],
    ['last-6-months', 'Last 6 months'], ['last-12-months', 'Last 12 months'], ['custom', 'Custom range'],
];

export function rangeFor(period) {
    return calendarRange(period, { nowMs: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}

export function periodFields(period, change) {
    const select = node('select');
    for (const [value, title] of presets) select.add(new Option(title, value));
    select.value = period.preset;
    const start = node('input'), end = node('input');
    start.type = end.type = 'date';
    const from = field('From', start), to = field('Through', end);
    const ymd = ms => new Date(ms).toLocaleDateString('sv-SE');
    const initial = rangeFor(period);
    start.value = period.startDate ?? ymd(initial.startMs);
    end.value = period.endDate ?? ymd(initial.endMs - 1);
    from.hidden = to.hidden = select.value !== 'custom';
    function read() {
        const preset = select.value;
        from.hidden = to.hidden = preset !== 'custom';
        change(preset === 'custom' ? { preset, startDate: start.value, endDate: end.value } : { preset });
    }
    select.onchange = start.oninput = end.oninput = read;
    return [field('Date range', select), from, to];
}
