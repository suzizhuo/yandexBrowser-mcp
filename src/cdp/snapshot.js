/**
 * Turns a Chrome DevTools Accessibility.getFullAXTree response into a compact
 * YAML-ish page snapshot with stable element references:
 *
 *   - heading "Welcome" [level=1] [ref=e1]
 *   - button "Submit" [ref=e2]
 *   - textbox "Name" [ref=e3]: Alice
 *   - link "More" [ref=e4]:
 *     - /url: /more
 *
 * The reference map (ref -> backendDOMNodeId) is used to resolve actions
 * without Playwright's injected script engine.
 */

const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox']);
const PROMOTE_ROLES = new Set(['RootWebArea', 'WebArea', 'none', 'presentation', 'LabelText', 'Ignored']);
const SKIP_ROLES = new Set(['InlineTextBox', 'LineBreak', 'MenuListPopup']);

function displayRole(role) {
  if (!role) return 'generic';
  return role.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function clean(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeName(value) {
  return clean(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function propMap(node) {
  const map = new Map();
  for (const prop of node.properties || []) map.set(prop.name, prop.value ? prop.value.value : undefined);
  return map;
}

function truthy(value) {
  return value === true || value === 'true';
}

function findSelectedOption(node, byId) {
  const stack = [...(node.childIds || [])];
  const seen = new Set();
  while (stack.length) {
    const id = stack.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const child = byId.get(id);
    if (!child) continue;
    const role = child.role?.value;
    if (role === 'menuitem' || role === 'option') {
      const props = propMap(child);
      if (truthy(props.get('selected'))) return clean(child.name?.value);
    }
    if (child.childIds) stack.push(...child.childIds);
  }
  return '';
}

/**
 * @param {Array} axNodes Accessibility.getFullAXTree nodes
 * @param {{activeBackendNodeId?: number, hrefs?: Map<number,string>, maxNodes?: number}} options
 * @returns {{text: string, refs: Map<string, {backendNodeId:number, role:string, name:string, value:string}>}}
 */
export function buildSnapshot(axNodes, options = {}) {
  const byId = new Map();
  for (const node of axNodes) {
    if (node.nodeId) byId.set(node.nodeId, node);
  }
  let root = axNodes.find((node) => node.role?.value === 'RootWebArea');
  if (!root) root = axNodes.find((node) => !node.parentId) || axNodes[0];
  if (!root) return { text: '', refs: new Map() };

  const visited = new Set();
  const refs = new Map();
  let refCounter = 0;
  const maxNodes = options.maxNodes || 20000;
  let processed = 0;

  function transformChildren(node, out) {
    for (const childId of node.childIds || []) transform(childId, out);
  }

  function transform(nodeId, out) {
    if (!nodeId || visited.has(nodeId)) return;
    visited.add(nodeId);
    if (++processed > maxNodes) return;
    const node = byId.get(nodeId);
    if (!node) return;

    if (node.ignored) {
      transformChildren(node, out);
      return;
    }
    const rawRole = node.role?.value || '';
    if (PROMOTE_ROLES.has(rawRole)) {
      transformChildren(node, out);
      return;
    }
    if (SKIP_ROLES.has(rawRole)) return;

    if (rawRole === 'StaticText') {
      const text = clean(node.name?.value);
      if (text) out.texts.push(text);
      return;
    }
    if (rawRole === 'Iframe') {
      // Frame content is not part of the main-frame AX tree in a usable way;
      // keep a single iframe marker.
      const name = clean(node.name?.value);
      out.nodes.push({
        role: 'iframe',
        name,
        props: [],
        ref: null,
        value: '',
        text: '',
        href: '',
        children: [],
        info: node.backendDOMNodeId
          ? { backendNodeId: node.backendDOMNodeId, role: 'iframe', name, value: '' }
          : null,
      });
      return;
    }

    const role = displayRole(rawRole);
    const childAcc = { nodes: [], texts: [] };
    // A combobox's popup options are represented by its value; don't list them.
    if (role !== 'combobox') transformChildren(node, childAcc);

    const props = propMap(node);
    const name = clean(node.name?.value);
    let value =
      node.value && node.value.value !== undefined && node.value.value !== null
        ? String(node.value.value)
        : '';
    if (role === 'combobox' && !value) {
      value = findSelectedOption(node, byId);
    }

    const propList = [];
    if (role === 'heading' && props.get('level') !== undefined) propList.push(`level=${props.get('level')}`);
    const checked = props.get('checked');
    if (truthy(checked)) propList.push('checked');
    else if (checked === 'mixed') propList.push('checked=mixed');
    if (truthy(props.get('selected'))) propList.push('selected');
    if (truthy(props.get('expanded'))) propList.push('expanded');
    if (truthy(props.get('disabled'))) propList.push('disabled');
    if (truthy(props.get('required'))) propList.push('required');
    if (truthy(props.get('readonly'))) propList.push('readonly');
    if (truthy(props.get('pressed'))) propList.push('pressed');
    if (options.activeBackendNodeId && node.backendDOMNodeId === options.activeBackendNodeId) {
      propList.push('active');
    }

    const children = childAcc.nodes;
    const text = clean(childAcc.texts.join(' '));
    const genericLike = role === 'generic' || role === 'group' || role === 'section';
    const hasBackend = node.backendDOMNodeId !== undefined && node.backendDOMNodeId !== 0;

    if (genericLike && !name && !value) {
      // Transparent wrappers add noise: promote their content.
      if (children.length) {
        for (const child of children) out.nodes.push(child);
        if (text) out.texts.push(text);
        return;
      }
      if (!text && propList.length === 0) return;
    }

    const displayValue = VALUE_ROLES.has(role) && value ? clean(value) : '';
    const info = hasBackend
      ? { backendNodeId: node.backendDOMNodeId, role, name, value: displayValue || (VALUE_ROLES.has(role) ? clean(value) : '') }
      : null;

    out.nodes.push({
      role,
      name,
      props: propList,
      ref: null,
      value: displayValue,
      text: !name && children.length === 0 ? text : '',
      href: role === 'link' && hasBackend && options.hrefs ? options.hrefs.get(node.backendDOMNodeId) || '' : '',
      children: name ? children : children, // keep children under named nodes too (e.g. buttons with icons)
      info,
    });
  }

  const rootOut = { nodes: [], texts: [] };
  transform(root.nodeId, rootOut);

  const lines = [];

  function render(node, depth) {
    if (node.info) {
      const ref = `e${++refCounter}`;
      refs.set(ref, node.info);
      node.info.ref = ref;
      node.ref = ref;
    }
    const pad = '  '.repeat(depth);
    let line = `${pad}- ${node.role}`;
    if (node.name) line += ` "${escapeName(node.name)}"`;
    for (const prop of node.props) line += ` [${prop}]`;
    if (node.ref) line += ` [ref=${node.ref}]`;
    const hasKids = node.children.length > 0 || Boolean(node.href);
    if (hasKids) line += ':';
    else if (node.value) line += `: ${node.value}`;
    else if (node.text) line += `: ${node.text}`;
    lines.push(line);
    if (node.href) lines.push(`${pad}  - /url: ${node.href}`);
    for (const child of node.children) render(child, depth + 1);
  }

  for (const node of rootOut.nodes) render(node, 0);
  if (!rootOut.nodes.length && rootOut.texts.length) {
    lines.push(`- text: ${clean(rootOut.texts.join(' '))}`);
  }

  return { text: lines.join('\n'), refs };
}
