/* params.js: builds a settings form from the parameter list Studio returns for a block. */
import { el } from './studio.js';

const isTrue = (v) => ['true', '1', 'on'].includes(String(v).toLowerCase());

/** Rows for `items` (DSPGroupItem in the API). Returns { read } with every value as text, as Studio wants them. */
export function renderParams(root, items, values = {}) {
    const fields = new Map();
    const rows = items.filter((p) => p.shouldShow !== false).map((p) => {
        const id = `param-${p.param}`;
        const start = values[p.param] ?? p.value ?? p.defaultValue ?? '';
        let input;
        if (p.selectOptions?.length || p.type === 'select') {
            input = el('select', { id }, ...(p.selectOptions ?? []).map((o) => el('option', { value: o.value }, o.optionLabel ?? o.value)));
            input.value = start;
        } else if (p.type === 'boolean' || p.type === 'flag') {
            input = el('input', { id, type: 'checkbox' });
            input.checked = isTrue(start);
        } else {
            const number = p.type === 'int' || p.type === 'float';
            input = el('input', { id, type: number ? 'number' : 'text', ...(number ? { step: p.type === 'int' ? 1 : 'any' } : {}),
                ...(p.minVal === undefined ? {} : { min: p.minVal }), ...(p.maxVal === undefined ? {} : { max: p.maxVal }),
                ...(p.placeholder ? { placeholder: p.placeholder } : {}) });
            input.value = start;
            input.required = number && start !== '';
        }
        input.disabled = Boolean(p.readonly);
        const label = el('label', { for: id }, p.name);
        if (p.help) label.append(el('span', { class: 'help', title: p.help, role: 'img', tabindex: 0, 'aria-label': p.help }, '?'));
        const row = el('div', { class: 'param' }, label, input);
        const read = () => (input.type === 'checkbox' ? (/^[01]$/.test(String(start)) ? String(Number(input.checked)) : String(input.checked)) : input.value);
        fields.set(p.param, { p, row, read });
        return row;
    });
    const showRows = () => {
        for (const { p, row } of fields.values()) {
            const other = p.showIf && fields.get(p.showIf.parameter);
            if (other) row.hidden = (other.read() === String(p.showIf.value)) !== (p.showIf.operator === 'eq');
        }
    };
    root.replaceChildren(...rows);
    root.onchange = showRows;
    showRows();
    return { read: () => Object.fromEntries([...fields].map(([param, f]) => [param, f.read()])) };
}
