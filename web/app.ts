import { TailOutput } from './tail-output.js';
import { parseTimeline } from './timeline.js';
import { createGitHubView } from './github.js';

const githubView = createGitHubView();

type Action = 'start' | 'stop' | 'restart';
type Resource = {
  id: string; name: string; containerName: string | null; uiUrl: string | null; lifecycle: string; liveness: string; readiness: string;
  detail: string; checkedAt: string | null; configurationErrors: string[]; availableActions: Action[];
  lastAction?: { action: string; state: string; output: string; error?: string; truncated: boolean };
};
type State = { token: string; podmanError: string | null; resources: Resource[]; pollIntervalMs: number; localClient: boolean };
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
for (const frame of document.querySelectorAll<HTMLIFrameElement>('[data-grafana-path]')) {
  frame.src = `http://${window.location.hostname}:3000${frame.dataset.grafanaPath}`;
}
type MonitoredFile = { id: string; path: string; modifiedAt: string };
let monitoredFiles: MonitoredFile[] = [];
type PiContainer = { name: string; version: string; image: string; createdAt: string | null };
let piImage = 'localhost/pi';
let piContainers: PiContainer[] = [];
let piError: string | null = null;
type ComfyUIStatus = { up: boolean; url: string; running: number | null; pending: number | null; checkedAt: string; error: string | null };
let state: State | undefined;
let polling = false;
let timer: ReturnType<typeof setTimeout>;
const pending = new Set<string>();
const rows = new Map<string, HTMLTableRowElement>();
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (className) el.className = className; return el;
}
// Configured UI URLs point at the host's loopback; swap in whatever host this client actually connected to,
// so the links work identically for a local browser and a remote (e.g. tailnet) client.
function clientUrl(url: string) {
  const parsed = new URL(url);
  if (['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) parsed.hostname = window.location.hostname;
  return parsed.toString();
}
function banner(text: string | null) { element('banner').textContent = text; element('banner').hidden = !text; }
async function refresh() {
  if (polling) return;
  clearTimeout(timer); polling = true;
  try {
    const response = await fetch('/api/state');
    if (!response.ok) throw new Error(`Server returned HTTP ${response.status}`);
    state = await response.json() as State;
    element('connection').textContent = `Updated ${new Date().toLocaleTimeString()}`;
    banner(state.podmanError ? `Podman unavailable: ${state.podmanError}` : null);
    render();
    await Promise.all([refreshFiles(), refreshBuildProcesses(), refreshPiContainers(), refreshComfyUI()]);
  } catch (error) { element('connection').textContent = 'Disconnected'; banner(String(error)); }
  finally { polling = false; timer = setTimeout(refresh, state?.pollIntervalMs ?? 5000); }
}
function render() {
  if (!state) return;
  // Terminals open on the host's display, so remote clients don't get the column.
  document.body.classList.toggle('remote-client', !state.localClient);
  syncLogSources();
  element('containers-tab').textContent = `Containers (${state.resources.length})`;
  element('total').textContent = String(state.resources.length);
  element('running').textContent = String(state.resources.filter(r => r.lifecycle === 'running').length);
  element('healthy').textContent = String(state.resources.filter(r => r.readiness === 'healthy').length);
  element('attention').textContent = String(state.resources.filter(r => r.lifecycle !== 'running' || r.liveness === 'unhealthy' || r.readiness === 'unhealthy' || r.configurationErrors.length > 0).length);
  for (const resource of state.resources) {
    let row = rows.get(resource.id);
    if (!row) { row = node('tr'); rows.set(resource.id, row); element('resources').append(row); }
    // Preserve keyboard focus and output-panel state across polling updates.
    const focused = row.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.control : undefined;
    const expanded = row.querySelector('details')?.open ?? false;
    const name = node('th', undefined, 'container-info'); name.scope = 'row';
    name.append(node('div', resource.containerName ?? 'Container name not configured', 'container-name'), node('div', resource.name, 'resource-name'));
    // data-label tags let the mobile stylesheet render each cell with a field label in card layout.
    const status = node('td'); status.dataset.label = 'Status';
    status.append(node('span', resource.lifecycle, `badge ${resource.lifecycle}`));
    const liveness = node('td'); liveness.dataset.label = 'Liveness';
    liveness.append(node('span', resource.liveness, `badge ${resource.liveness}`));
    const readiness = node('td'); readiness.dataset.label = 'Readiness';
    readiness.append(node('span', resource.readiness, `badge ${resource.readiness}`));
    const content: Node[] = [name, status, liveness, readiness];
    if (resource.configurationErrors.length) {
      const errors = node('div', undefined, 'config-errors');
      const list = node('ul'); for (const error of resource.configurationErrors) list.append(node('li', error));
      errors.append(node('strong', 'Configuration required'), list); name.append(errors);
    }
    for (const action of ['start', 'stop', 'restart'] as const) {
      const button = node('button', action[0].toUpperCase() + action.slice(1), action);
      button.dataset.control = action;
      button.disabled = pending.has(resource.id) || !resource.availableActions.includes(action);
      button.title = button.disabled ? 'Unavailable in the current state, or missing a creation script for an absent container' : `${action} ${resource.name}`;
      button.setAttribute('aria-label', `${action} ${resource.name}`);
      button.onclick = () => void act(resource, action);
      const cell = node('td'); cell.append(button); content.push(cell);
    }
    const logs = node('button', 'View logs'); logs.dataset.control = 'logs';
    logs.disabled = ['missing', 'unknown', 'unconfigured'].includes(resource.lifecycle);
    logs.setAttribute('aria-label', `View logs for ${resource.name}`);
    logs.onclick = () => openLogs(resource);
    const logCell = node('td'); logCell.append(logs); content.push(logCell);
    const terminal = node('button', 'Terminal'); terminal.dataset.control = 'terminal';
    terminal.disabled = resource.lifecycle !== 'running';
    terminal.title = terminal.disabled ? 'Requires a running container' : `Open a terminal inside ${resource.name}`;
    terminal.setAttribute('aria-label', `Open a terminal inside ${resource.name}`);
    terminal.onclick = () => void openTerminal(resource);
    const terminalCell = node('td', undefined, 'terminal-column'); terminalCell.append(terminal); content.push(terminalCell);
    if (resource.lastAction) {
      const action = resource.lastAction;
      const details = node('details'); details.open = expanded;
      details.append(node('summary', `${action.action}: ${action.state}${action.truncated ? ' · output truncated' : ''}`, action.state === 'running' ? 'action-running' : ''));
      if (action.error) details.append(node('div', action.error, 'action-error'));
      details.append(node('pre', action.output || 'No command output.'));
      if (action.state === 'succeeded') details.append(node('p', 'Commands completed; check lifecycle and readiness above.'));
      name.append(details);
    }
    const uiCell = node('td');
    if (resource.uiUrl) {
      const link = node('a', 'UI', 'ui-link');
      link.href = clientUrl(resource.uiUrl); link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.setAttribute('aria-label', `Open UI for ${resource.name}`);
      uiCell.append(link);
    }
    content.push(uiCell);
    const checked = node('td', resource.checkedAt ? new Date(resource.checkedAt).toLocaleTimeString() : 'Not checked yet', 'checked-time');
    checked.dataset.label = 'Checked';
    content.push(checked);
    row.replaceChildren(...content);
    if (focused) row.querySelector<HTMLButtonElement>(`[data-control="${focused}"]`)?.focus();
  }
  for (const [id, row] of rows) {
    if (!state.resources.some(resource => resource.id === id)) { row.remove(); rows.delete(id); }
  }
}
async function act(resource: Resource, action: Action) {
  if (!state || pending.has(resource.id)) return;
  if (action !== 'start' && !window.confirm(`${action === 'restart' ? 'Restart' : 'Stop'} ${resource.name}? This may interrupt active AI requests.`)) return;
  pending.add(resource.id); render();
  try {
    const response = await fetch(`/api/resources/${resource.id}/actions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Control-Token': state.token },
      body: JSON.stringify({ action, confirmed: action !== 'start' })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'Action failed');
  } catch (error) { window.alert(String(error)); }
  finally { pending.delete(resource.id); await refresh(); render(); }
}
let stream: EventSource | undefined;
// The Logs tab shows one selected log at a time: a container log or an open file tail.
let activeLogs: string | null = null;
let currentTab: string | null = ':home';
type LogView = {
  key: string; title: string; eyebrow: string; buffer: TailOutput; saved: string;
  tools: HTMLElement; status: HTMLElement; autoscroll: HTMLInputElement;
  fileId?: string; lineLimit?: number; mode?: 'raw' | 'timeline';
  timelineEl?: HTMLElement; timelineSelected?: string;
  rawButton?: HTMLButtonElement; timelineButton?: HTMLButtonElement;
};
const logViews = new Map<string, LogView>();
function stopStream() { stream?.close(); stream = undefined; }
// Container views are created on first selection; file views on first Tail check.
function ensureContainerView(resource: Resource): LogView {
  let view = logViews.get(resource.id);
  if (!view) {
    const status = node('span'); status.setAttribute('role', 'status');
    const autoscroll = node('input'); autoscroll.type = 'checkbox'; autoscroll.checked = true;
    view = { key: resource.id, title: resource.name, eyebrow: 'CONTAINER LOGS · LAST 200 LINES + LIVE', buffer: new TailOutput(), saved: '',
      tools: node('div', undefined, 'log-tools'), status, autoscroll };
    createLogTools(view, false);
    logViews.set(resource.id, view);
  }
  view.title = resource.containerName ?? resource.name;
  return view;
}
function createLogTools(view: LogView, isFile: boolean) {
  const tools = view.tools;
  if (isFile) {
    const lines = node('select');
    for (const count of [50, 100, 200, 500, 1000]) {
      const option = node('option', String(count)); option.value = String(count); option.selected = count === (view.lineLimit ?? 200);
      lines.append(option);
    }
    const linesLabel = node('label'); linesLabel.append('Lines ', lines);
    lines.onchange = () => {
      view.lineLimit = Number(lines.value);
      view.eyebrow = `FILE TAIL · LAST ${view.lineLimit} LINES + LIVE`;
      const text = view.buffer.setLineLimit(view.lineLimit);
      view.saved = text;
      if (activeLogs === view.key) {
        element('logs-eyebrow').textContent = view.eyebrow;
        element('logs-output').textContent = text;
        if (view.timelineEl) {
          renderTimeline(view);
          if (view.autoscroll.checked) scrollTimelineToLiveEdge(view);
        }
      }
      startLogs(view.key);
    };
    tools.append(linesLabel);
  }
  const label = node('label'); label.append(view.autoscroll, ' Auto-scroll');
  tools.append(label);
  // JSONL tails get Raw/Timeline modes; the shared timeline element hosts the parsed event graph.
  if (view.timelineEl) {
    const rawButton = node('button', 'Raw');
    const timelineButton = node('button', 'Timeline');
    const setMode = (mode: 'raw' | 'timeline') => { view.mode = mode; applyViewMode(view); };
    rawButton.onclick = () => setMode('raw');
    timelineButton.onclick = () => setMode('timeline');
    view.rawButton = rawButton; view.timelineButton = timelineButton;
    const switcher = node('span', undefined, 'view-switch'); switcher.append(rawButton, timelineButton);
    tools.append(switcher);
  }
  const clear = node('button', 'Clear view');
  clear.onclick = () => {
    view.buffer.clear(); view.saved = '';
    if (activeLogs === view.key) {
      element('logs-output').textContent = '';
      if (view.timelineEl) renderTimeline(view);
    }
  };
  const reconnect = node('button', 'Reconnect'); reconnect.onclick = () => startLogs(view.key);
  tools.append(clear, reconnect);
  if (isFile) {
    const close = node('button', 'Stop tail'); close.onclick = () => closeFileTail(view.key);
    tools.append(close);
  }
  tools.append(view.status);
}
// Rebuild the source picker only when the available logs change, keeping the current selection.
let logSourceSignature: string | null = null;
function syncLogSources() {
  if (!state) return;
  for (const key of [...logViews.keys()]) {
    if (!key.startsWith('file:') && !state.resources.some(resource => resource.id === key)) logViews.delete(key);
  }
  if (activeLogs && !logViews.has(activeLogs)) {
    activeLogs = null;
    if (currentTab === ':logs') showLogsPlaceholder();
  }
  const signature = state.resources.map(resource => `${resource.id}:${resource.containerName ?? ''}`).join('|')
    + '#' + [...logViews.keys()].filter(key => key.startsWith('file:')).sort().join('|');
  if (signature === logSourceSignature) return;
  logSourceSignature = signature;
  const select = element<HTMLSelectElement>('logs-source');
  select.replaceChildren();
  const placeholder = node('option', 'Select a log…'); placeholder.value = '';
  select.append(placeholder);
  for (const resource of state.resources) {
    const option = node('option', `${resource.containerName ?? resource.name} logs`);
    option.value = resource.id; option.title = resource.name;
    select.append(option);
  }
  for (const key of [...logViews.keys()].filter(key => key.startsWith('file:')).sort()) {
    const file = monitoredFiles.find(file => `file:${file.id}` === key);
    const option = node('option', file ? file.path.split('/').pop()! : key);
    option.value = key; option.title = file?.path ?? '';
    select.append(option);
  }
  select.value = activeLogs ?? '';
}
function showLogsPlaceholder() {
  element('logs-title').textContent = 'No log selected';
  element('logs-eyebrow').textContent = 'CONTAINER AND FILE LOGS';
  element('logs-tools').replaceChildren();
  const output = element('logs-output'); output.textContent = ''; output.hidden = false;
  element('logs-timeline').hidden = true;
}
function applyViewMode(view: LogView) {
  const mode = view.mode ?? 'raw';
  view.rawButton?.setAttribute('aria-pressed', String(mode === 'raw'));
  view.timelineButton?.setAttribute('aria-pressed', String(mode === 'timeline'));
  element('logs-output').hidden = mode !== 'raw';
  element('logs-timeline').hidden = !view.timelineEl || mode !== 'timeline';
  if (view.timelineEl && mode === 'timeline') {
    renderTimeline(view);
    if (view.autoscroll.checked) scrollTimelineToLiveEdge(view);
  }
}
function setActiveLog(key: string | null, start: boolean) {
  stopStream();
  const previous = activeLogs;
  if (previous && previous !== key && logViews.has(previous)) {
    const view = logViews.get(previous)!;
    view.saved = element('logs-output').textContent;
    view.status.textContent = 'Paused — select this log to reconnect';
  }
  activeLogs = key;
  element<HTMLSelectElement>('logs-source').value = key ?? '';
  // A container picked in the source picker has no view until first opened: create it now.
  if (key && !key.startsWith('file:') && !logViews.has(key) && state) {
    const resource = state.resources.find(resource => resource.id === key);
    if (resource) ensureContainerView(resource);
  }
  if (!key || !logViews.has(key)) { showLogsPlaceholder(); return; }
  const view = logViews.get(key)!;
  element('logs-title').textContent = view.title;
  element('logs-eyebrow').textContent = view.eyebrow;
  element('logs-tools').replaceChildren(view.tools);
  element('logs-output').textContent = view.saved;
  applyViewMode(view);
  if (start && currentTab === ':logs') startLogs(key);
}
function selectTab(id: string | null) {
  if (id === currentTab) return;
  stopStream();
  if (activeLogs && logViews.has(activeLogs)) logViews.get(activeLogs)!.status.textContent = 'Paused — select this log to reconnect';
  currentTab = id;
  githubView.setActive(id === ':github');
  element('github-panel').hidden = id !== ':github';
  element('github-tab').setAttribute('aria-selected', String(id === ':github'));
  element('github-tab').tabIndex = id === ':github' ? 0 : -1;
  element('home-panel').hidden = id !== ':home';
  element('home-tab').setAttribute('aria-selected', String(id === ':home'));
  element('home-tab').tabIndex = id === ':home' ? 0 : -1;
  element('build-processes-panel').hidden = id !== ':build-processes';
  element('build-processes-tab').setAttribute('aria-selected', String(id === ':build-processes'));
  element('build-processes-tab').tabIndex = id === ':build-processes' ? 0 : -1;
  element('files-panel').hidden = id !== ':files';
  element('files-tab').setAttribute('aria-selected', String(id === ':files'));
  element('files-tab').tabIndex = id === ':files' ? 0 : -1;
  element('comfyui-panel').hidden = id !== ':comfyui';
  element('comfyui-tab').setAttribute('aria-selected', String(id === ':comfyui'));
  element('comfyui-tab').tabIndex = id === ':comfyui' ? 0 : -1;
  element('logs-panel').hidden = id !== ':logs';
  element('logs-tab').setAttribute('aria-selected', String(id === ':logs'));
  element('logs-tab').tabIndex = id === ':logs' ? 0 : -1;
  element('containers-panel').hidden = id !== null;
  element('containers-tab').setAttribute('aria-selected', String(id === null));
  element('containers-tab').tabIndex = id === null ? 0 : -1;
  if (id === ':logs' && activeLogs) startLogs(activeLogs);
}
function startLogs(id: string) {
  if (activeLogs !== id) return;
  stopStream();
  const view = logViews.get(id);
  if (!view) return;
  const output = element('logs-output');
  const resource = state?.resources.find(resource => resource.id === id);
  if (!view.fileId && (!resource || ['missing', 'unknown', 'unconfigured'].includes(resource.lifecycle))) {
    view.status.textContent = 'Logs unavailable in the current container state'; return;
  }
  view.status.textContent = 'Connecting…';
  // A reconnect includes the recent tail again; retain prior output until new data arrives.
  let first = true;
  const source = new EventSource(view.fileId ? `/api/files/${view.fileId}/logs?lines=${view.lineLimit ?? 200}` : `/api/resources/${id}/logs`); stream = source;
  source.onopen = () => { if (stream === source) view.status.textContent = 'Live'; };
  source.addEventListener('log', event => {
    if (stream !== source) return;
    if (first) { view.buffer.clear(); output.textContent = ''; first = false; }
    const text = JSON.parse((event as MessageEvent).data) as string;
    const rendered = view.buffer.append(text);
    output.textContent = rendered;
    view.saved = rendered;
    if (view.autoscroll.checked) output.scrollTop = output.scrollHeight;
    // The timeline re-parses the raw buffer on every chunk, staying in lockstep with the tail.
    if (view.mode === 'timeline' && view.timelineEl) {
      renderTimeline(view);
      if (view.autoscroll.checked) scrollTimelineToLiveEdge(view);
    }
  });
  source.addEventListener('ended', event => {
    if (stream !== source) return;
    view.status.textContent = JSON.parse((event as MessageEvent).data); stopStream();
  });
  source.onerror = () => {
    if (stream !== source) return;
    view.status.textContent = 'Disconnected or unavailable — reconnect to retry'; stopStream();
  };
}
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgNode<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  return el;
}
function scrollTimelineToLiveEdge(view: LogView) {
  const scroll = view.timelineEl?.querySelector('.timeline-scroll');
  if (scroll) scroll.scrollLeft = scroll.scrollWidth;
}
function renderTimelineDetail(view: LogView, panel: HTMLElement) {
  const event = parseTimeline(view.buffer.rawText()).find(event => event.id === view.timelineSelected);
  panel.replaceChildren();
  if (!event) { panel.append(node('p', 'Select an event on the graph to inspect it.', 'timeline-hint')); return; }
  const head = node('div', undefined, 'timeline-head');
  const time = node('time', event.at != null ? new Date(event.at).toLocaleString() : '—');
  if (event.at != null) time.dateTime = new Date(event.at).toISOString();
  head.append(node('span', event.kind === 'inference' ? 'INFERENCE' : 'TOOL', `badge ${event.kind}`), node('strong', event.title), time);
  for (const chip of event.meta) head.append(node('span', chip, 'timeline-meta'));
  panel.append(head, node('p', event.summary, 'timeline-summary'), node('pre', event.detail));
}
function selectTimelineEvent(view: LogView, id: string) {
  view.timelineSelected = id;
  const container = view.timelineEl!;
  for (const el of container.querySelectorAll('.selected')) el.classList.remove('selected');
  container.querySelector(`[data-event-id="${CSS.escape(id)}"]`)?.classList.add('selected');
  const panel = container.querySelector('.timeline-detail');
  if (panel) renderTimelineDetail(view, panel as HTMLElement);
}
// Events are plotted left-to-right with time on the X axis: inference turns and tool calls on separate lanes.
function renderTimeline(view: LogView) {
  const container = view.timelineEl!;
  const events = parseTimeline(view.buffer.rawText()).filter(event => event.at != null);
  const scrollLeft = container.querySelector('.timeline-scroll')?.scrollLeft ?? 0;
  container.replaceChildren();
  if (!events.length) { container.append(node('p', 'No events parsed yet.', 'timeline-empty')); return; }
  const t0 = Math.min(...events.map(event => event.at!));
  const t1 = Math.max(...events.map(event => event.endAt ?? event.at!));
  const span = Math.max(t1 - t0, 1000);
  const labelWidth = 76, padRight = 24, inferenceY = 52, toolY = 118, axisY = 162, height = 186;
  const width = Math.max(900, events.length * 14 + labelWidth + padRight + 20);
  const x = (at: number) => labelWidth + ((at - t0) / span) * (width - labelWidth - padRight);
  const svg = svgNode('svg', { width: String(width), height: String(height), class: 'timeline-graph', role: 'list', 'aria-label': 'Event timeline' });
  for (const [label, y] of [['INFERENCE', inferenceY], ['TOOL CALLS', toolY]] as const) {
    const laneLabel = svgNode('text', { x: '8', y: String(y + 4), class: 'lane-label' });
    laneLabel.textContent = label;
    svg.append(laneLabel, svgNode('line', { x1: String(labelWidth), x2: String(width - padRight), y1: String(y), y2: String(y), class: 'lane' }));
  }
  const ticks = 6;
  const dateTicks = span >= 12 * 3600 * 1000;
  for (let i = 0; i <= ticks; i++) {
    const at = t0 + (span * i) / ticks;
    const tx = x(at);
    svg.append(svgNode('line', { x1: String(tx), x2: String(tx), y1: '24', y2: String(axisY), class: 'grid' }));
    const tick = svgNode('text', { x: String(tx), y: String(axisY + 16), class: 'tick', 'text-anchor': 'middle' });
    tick.textContent = new Date(at)[dateTicks ? 'toLocaleString' : 'toLocaleTimeString']();
    svg.append(tick);
  }
  svg.append(svgNode('line', { x1: String(labelWidth), x2: String(width - padRight), y1: String(axisY), y2: String(axisY), class: 'axis' }));
  for (const event of events) {
    const y = event.kind === 'inference' ? inferenceY : toolY;
    const cls = `${event.kind}${event.error ? ' error' : ''}${event.id === view.timelineSelected ? ' selected' : ''}`;
    const shape = event.kind === 'tool' && event.endAt != null && event.endAt > event.at!
      ? svgNode('rect', { x: String(x(event.at!)), y: String(y - 5), width: String(Math.max(x(event.endAt) - x(event.at!), 3)), height: '10', rx: '3', class: `bar ${cls}` })
      : svgNode('circle', { cx: String(x(event.at!)), cy: String(y), r: '5', class: `marker ${cls}` });
    shape.dataset.eventId = event.id;
    shape.setAttribute('tabindex', '0');
    shape.setAttribute('role', 'listitem');
    const when = new Date(event.at!).toLocaleTimeString();
    shape.setAttribute('aria-label', `${event.kind === 'inference' ? 'Inference' : 'Tool call'} ${event.title} at ${when}: ${event.summary}`);
    const tooltip = svgNode('title'); tooltip.textContent = `${when} · ${event.title} · ${event.summary}`; shape.append(tooltip);
    shape.addEventListener('click', () => selectTimelineEvent(view, event.id));
    shape.addEventListener('keydown', keyEvent => {
      const key = keyEvent as KeyboardEvent;
      if (key.key === 'Enter' || key.key === ' ') { key.preventDefault(); selectTimelineEvent(view, event.id); }
    });
    svg.append(shape);
  }
  const legend = node('p', undefined, 'timeline-legend');
  legend.append(node('span', '●', 'legend-inference'), ' Inference turn  ', node('span', '▬', 'legend-tool'), ' Tool call (bar = call duration, red = error)');
  const scroll = node('div', undefined, 'timeline-scroll');
  scroll.append(svg);
  const detail = node('div', undefined, 'timeline-detail');
  renderTimelineDetail(view, detail);
  container.append(legend, scroll, detail);
  scroll.scrollLeft = scrollLeft;
}
function openLogs(resource: Resource) {
  ensureContainerView(resource);
  setActiveLog(resource.id, true);
  selectTab(':logs');
  element('logs-output').focus();
}
function closeFileTail(key: string) {
  if (!logViews.has(key)) return;
  logViews.delete(key);
  if (activeLogs === key) {
    activeLogs = null;
    if (currentTab === ':logs') showLogsPlaceholder();
  }
  syncLogSources();
  renderFiles();
}
async function openTerminal(resource: Resource) {
  if (!state) return;
  try {
    const response = await fetch(`/api/resources/${resource.id}/terminal`, { method: 'POST', headers: { 'X-Control-Token': state.token } });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'Terminal failed to open');
  } catch (error) { window.alert(String(error)); }
}
async function refreshPiContainers() {
  try {
    const response = await fetch('/api/pi-containers');
    const data = await response.json().catch(() => null) as { image?: string; containers?: PiContainer[] | null; error?: string | null } | null;
    if (!response.ok) throw new Error(data?.error ?? `Pi container scan returned HTTP ${response.status}`);
    piImage = data?.image ?? piImage;
    piContainers = data?.containers ?? [];
    piError = null;
  } catch (error) {
    piContainers = [];
    piError = error instanceof Error ? error.message : String(error);
  }
  renderPiContainers();
}
function renderPiContainers() {
  const body = element('pi-containers');
  body.replaceChildren();
  for (const container of piContainers) {
    const row = node('tr');
    const name = node('th', container.name); name.scope = 'row'; name.className = 'container-name';
    const version = node('td'); version.append(node('span', container.version, 'badge pi-version'));
    const created = node('td');
    if (container.createdAt) {
      const time = node('time', new Date(container.createdAt).toLocaleString());
      time.dateTime = container.createdAt;
      created.append(time);
    } else created.textContent = 'Unknown';
    row.append(name, version, created);
    body.append(row);
  }
  if (!piContainers.length) {
    const row = node('tr');
    const cell = node('td', piError
      ? `Scan unavailable: ${piError}`
      : `No containers are running from the ${piImage} image.`);
    cell.colSpan = 3; row.append(cell); body.append(row);
  }
  element('pi-status').textContent = piError
    ? `Podman scan unavailable: ${piError}`
    : `${piContainers.length} running from ${piImage} · Updated ${new Date().toLocaleTimeString()}`;
}
async function refreshComfyUI() {
  try {
    const response = await fetch('/api/comfyui');
    if (!response.ok) throw new Error(`ComfyUI probe returned HTTP ${response.status}`);
    renderComfyUI(await response.json() as ComfyUIStatus);
  } catch (error) {
    renderComfyUI({ up: false, url: '', running: null, pending: null, checkedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
  }
}
function renderComfyUI(status: ComfyUIStatus) {
  // The ComfyUI tab exists only while the server's /queue probe succeeds.
  element('comfyui-tab').hidden = !status.up;
  if (!status.up) {
    if (currentTab === ':comfyui') selectTab(':home');
    element('comfyui-panel').hidden = true;
    element('comfyui-status').textContent = `ComfyUI is not reachable${status.error ? `: ${status.error}` : ''}.`;
    return;
  }
  element('comfyui-running').textContent = status.running !== null ? String(status.running) : 'unknown';
  element('comfyui-pending').textContent = status.pending !== null ? String(status.pending) : 'unknown';
  element('comfyui-status').textContent = status.running !== null && status.pending !== null
    ? `${status.running} running, ${status.pending} pending from ${status.url} · Updated ${new Date(status.checkedAt).toLocaleTimeString()}`
    : `Queue counts unavailable${status.error ? `: ${status.error}` : ''} · Updated ${new Date(status.checkedAt).toLocaleTimeString()}`;
}
async function refreshFiles() {
  try {
    const response = await fetch('/api/files');
    if (!response.ok) throw new Error(`File scan returned HTTP ${response.status}`);
    const data = await response.json() as { files: MonitoredFile[]; errors: string[] };
    monitoredFiles = data.files;
    element('file-errors').textContent = data.errors.join('\n');
    renderFiles();
  } catch (error) { element('file-errors').textContent = String(error); }
}
function renderFiles() {
  element('files-tab').textContent = `Files (${monitoredFiles.length})`;
  const body = element('files');
  const focused = body.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.fileId : undefined;
  body.replaceChildren();
  for (const file of monitoredFiles) {
    const row = node('tr'); const name = node('th', file.path); name.scope = 'row';
    const date = node('td'); const time = node('time', new Date(file.modifiedAt).toLocaleString());
    time.dateTime = file.modifiedAt; date.append(time);
    const cell = node('td'); const label = node('label'); const checkbox = node('input');
    checkbox.type = 'checkbox'; checkbox.checked = logViews.has(`file:${file.id}`); checkbox.dataset.fileId = file.id;
    checkbox.setAttribute('aria-label', `Tail ${file.path}`);
    checkbox.onchange = () => {
      if (checkbox.checked) openFile(file);
      else closeFileTail(`file:${file.id}`);
    };
    label.append(checkbox, ' Tail'); cell.append(label); row.append(name, date, cell); body.append(row);
    if (focused === file.id) checkbox.focus();
  }
  if (!monitoredFiles.length) {
    const row = node('tr'); const cell = node('td', 'No matching files. Configure monitoredPaths in config.json.');
    cell.colSpan = 3; row.append(cell); body.append(row);
  }
}
function openFile(file: MonitoredFile) {
  const key = `file:${file.id}`;
  if (!logViews.has(key)) {
    const status = node('span'); status.setAttribute('role', 'status');
    const autoscroll = node('input'); autoscroll.type = 'checkbox'; autoscroll.checked = true;
    const view: LogView = { key, title: file.path, fileId: file.id, lineLimit: 200, mode: 'raw',
      buffer: new TailOutput(file.path, 200), eyebrow: 'FILE TAIL · LAST 200 LINES + LIVE', saved: '',
      tools: node('div', undefined, 'log-tools'), status, autoscroll };
    // JSONL files get a parsed event timeline alongside the raw tail.
    if (file.path.toLowerCase().endsWith('.jsonl')) view.timelineEl = element('logs-timeline');
    createLogTools(view, true);
    logViews.set(key, view);
  }
  syncLogSources();
  setActiveLog(key, true);
  selectTab(':logs');
  element('logs-output').focus();
  renderFiles();
}
type BuildProcess = { pid: number; command: string; startedAt: string; elapsedSeconds: number; cpuPercent: number; memoryBytes: number; memoryPercent: number };
function elapsedTime(seconds: number) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds % 86400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return `${days ? `${days}d ` : ''}${hours}h ${minutes}m ${seconds % 60}s`;
}
async function refreshBuildProcesses() {
  try {
    const response = await fetch('/api/build-processes');
    if (!response.ok) throw new Error(`Process scan returned HTTP ${response.status}`);
    const { processes, monitoredProcesses } = await response.json() as { processes: BuildProcess[]; monitoredProcesses: string[] };
    element('build-processes-tab').textContent = `Processes (${processes.length})`;
    const body = element('build-processes'); body.replaceChildren();
    for (const process of processes) {
      const row = node('tr');
      const command = node('th', process.command); command.scope = 'row';
      const started = node('td'); const time = node('time', new Date(process.startedAt).toLocaleString());
      time.dateTime = process.startedAt; started.append(time);
      row.append(node('td', String(process.pid)), command, started, node('td', elapsedTime(process.elapsedSeconds)),
        node('td', `${process.cpuPercent.toFixed(1)}%`), node('td', `${(process.memoryBytes / 1048576).toFixed(1)} MiB`), node('td', `${process.memoryPercent.toFixed(1)}%`));
      body.append(row);
    }
    if (!processes.length) {
      const row = node('tr'); const cell = node('td', monitoredProcesses.length ? 'No matching processes are running.' : 'No process names configured. Add monitoredProcesses in config.json.');
      cell.colSpan = 7; row.append(cell); body.append(row);
    }
    element('build-processes-status').textContent = `${processes.length} running · Monitoring: ${monitoredProcesses.join(', ') || 'none'} · Updated ${new Date().toLocaleTimeString()}`;
  } catch (error) {
    element('build-processes-tab').textContent = 'Processes';
    element('build-processes').replaceChildren();
    element('build-processes-status').textContent = `Process data unavailable: ${String(error)}`;
  }
}
element('home-logo').onclick = () => { selectTab(':home'); element('home-tab').focus(); };
element('home-tab').onclick = () => selectTab(':home');
element('github-tab').onclick = () => selectTab(':github');
element('comfyui-tab').onclick = () => selectTab(':comfyui');
element('build-processes-tab').onclick = () => selectTab(':build-processes');
element('files-tab').onclick = () => selectTab(':files');
element('logs-tab').onclick = () => selectTab(':logs');
element<HTMLSelectElement>('logs-source').onchange = () => setActiveLog(element<HTMLSelectElement>('logs-source').value || null, true);
element('containers-tab').onclick = () => selectTab(null);
element('tabs').addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  // Hidden tabs (e.g. ComfyUI while unreachable) are skipped.
  const tabs = Array.from(element('tabs').querySelectorAll<HTMLButtonElement>('[role="tab"]')).filter(tab => !tab.hidden);
  const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
    (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next].click(); tabs[next].focus();
});
element('refresh').onclick = () => { void refresh(); githubView.refresh(); };
window.addEventListener('pagehide', () => { stream?.close(); clearTimeout(timer); githubView.close(); });
void refresh();
