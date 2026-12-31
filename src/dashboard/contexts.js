// ── Contexts tab ──────────────────────────────────────────────────────────────
// Rows per context (agents, windows, cost), "Needs you" strip, Unsorted windows,
// tab-move suggestions. Plain JS, no build step. All text from the API is set
// with textContent, never innerHTML.
//
// All API calls and response parsing live in contexts-api.js (`api`, `normalize`),
// so shape changes only touch that file.

(function () {
  'use strict';

  // ── API layer (contexts-api.js: the only place that knows URLs and response shapes) ──

  var contextsApi = window.MCContextsApi;
  if (!contextsApi) return;
  var request = contextsApi.request;
  var api = contextsApi.api;
  var normalize = contextsApi.normalize;

  // ── State ────────────────────────────────────────────────────────────────

  var STATUS_LABEL = { working: 'Working', waiting: 'Waiting on you', idle: 'Idle', parked: 'Parked' };
  var NO_CONTROL_NOTE = "The Switchyard Mac app isn't connected, so windows can't be moved.";
  var ONE_DESKTOP_NOTE = 'With one desktop, switching moves other project windows off screen. Show all windows brings them back.';
  var logic = window.MCContextsLogic;

  var st = {
    data: null,
    loaded: false,
    error: '',         // the last load failed
    actionError: '',   // the server's reason the last action failed; kept until the next action
    notice: '',        // what the last action did, shown for a few seconds
    busy: {},          // action key -> true while a request is in flight
    renaming: null,    // window key being renamed
    newTopicFor: null, // window key waiting for a new topic name
    form: null,        // the live inline form, kept with its draft while a filter hides the row
    dirty: false,      // data arrived while editing; render when editing ends
    showSystem: false, // show windows from system/utility apps in Unsorted
    picking: null,     // window key whose assign picker is open
    noIcon: Object.create(null),        // bundle ids the server has no icon for: show the letter instead
    expanded: {},      // context ids whose full window list is open
  };

  var $view = document.getElementById('contexts-view');
  var $body = document.getElementById('contexts-body');
  var $sortBtn = document.getElementById('contexts-sort');
  var $showAllBtn = document.getElementById('contexts-show-all');
  var $badge = document.getElementById('contexts-badge');
  var $headTab = document.getElementById('view-tab-contexts');
  var $headOverview = document.getElementById('view-tab-overview');
  var $mobCount = document.getElementById('mob-contexts-count');
  if (!$view || !$body || !logic) return;

  // ── DOM helpers ──────────────────────────────────────────────────────────

  function h(tag, cls, text, attrs) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    if (attrs) Object.keys(attrs).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }

  function add(parent) {
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
    return parent;
  }

  function button(label, cls, key, onClick, disabled, title) {
    var b = h('button', 'ctx-btn ' + (cls || ''), label, { type: 'button', 'data-fk': key });
    if (disabled) b.disabled = true;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  function dot(color) {
    var d = h('i', 'ctx-dot');
    if (/^#[0-9a-fA-F]{3,8}$/.test(color)) d.style.background = color;
    return d;
  }

  function pill(status) {
    var p = h('span', 'ctx-pill ctx-pill-' + (STATUS_LABEL[status] ? status : 'idle'));
    add(p, h('i', 'ctx-pill-dot'), h('span', null, STATUS_LABEL[status] || status));
    return p;
  }

  function money(n) {
    if (n >= 1) return '$' + n.toFixed(2);
    return '$' + n.toFixed(n >= 0.01 ? 3 : 4);
  }

  // Windows from these apps are never project work: Unsorted hides them behind a toggle.
  var SYSTEM_BUNDLE_PREFIXES = ['com.apple.systempreferences', 'com.apple.finder', 'ph.pastelero.switchyard'];

  function isSystemWindow(w) {
    return SYSTEM_BUNDLE_PREFIXES.some(function (p) { return w.bundleId.indexOf(p) === 0; });
  }

  function isEditing() { return st.picking !== null || !!(st.form && st.form.isConnected); }

  // ── Loading and actions ──────────────────────────────────────────────────

  function setData(data) {
    // The app just connected, so a "not reporting" reason from an earlier action is out of date.
    if (st.data && !st.dirty && !st.error && JSON.stringify(data) === JSON.stringify(st.data)) return;
    if (data.windowControl && !(st.data && st.data.windowControl)) st.actionError = '';
    st.data = data;
    st.loaded = true;
    st.error = '';
    updateBadges();
    if (isEditing() || selectOpen) { st.dirty = true; return; }
    st.dirty = false;
    render();
  }

  // Replacing a focused native select closes its menu while the owner is choosing a desktop.
  var selectOpen = false;
  $body.addEventListener('pointerdown', function (e) { selectOpen = e.target.tagName === 'SELECT'; });
  $body.addEventListener('keydown', function (e) { if (e.target.tagName === 'SELECT') selectOpen = e.key !== 'Escape'; });
  $body.addEventListener('change', function () { selectOpen = false; });
  $body.addEventListener('focusout', function (e) {
    if (e.target.tagName !== 'SELECT') return;
    selectOpen = false;
    setTimeout(function () { if (st.dirty && !isEditing() && !selectOpen) render(); }, 0);
  });

  // Replies and socket pushes can land out of order; an older reply must not put back the view before an action.
  var replies = logic.replyGate();

  function load() {
    var seq = replies.start();
    return api.list().then(function (data) { if (replies.accept(seq)) setData(data); }).catch(function (err) {
      if (!replies.accept(seq)) return;
      st.loaded = true;
      st.error = "Couldn't load contexts: " + err.message;
      if (!isEditing()) render();
    });
  }

  var noticeTimer = null;

  // Runs one action, then refetches whatever the outcome. `name` is the context the action is about, if any.
  // The result is always said out loud: a notice when it worked, the server's reason when it did not.
  function act(key, fn, name) {
    if (st.busy[key]) return Promise.resolve();
    var failed = false;
    st.busy[key] = true;
    st.actionError = '';
    st.notice = '';
    clearTimeout(noticeTimer);
    if (!isEditing()) render();
    st.followUp = null;
    return Promise.resolve().then(fn).then(function (res) {
      // An action may answer with its own words and one follow-up button (Go, Undo).
      st.notice = (res && res.notice) || logic.doneText(key.split(':')[0], name);
      st.followUp = (res && res.followUp) || null;
      clearTimeout(noticeTimer); // an earlier action may have finished while this one ran
      noticeTimer = setTimeout(function () { st.notice = ''; st.followUp = null; feedback(st.data); }, st.followUp ? 20000 : 4000);
    }).catch(function (err) {
      failed = true;
      st.actionError = err.message || 'That did not work.';
    }).then(function () {
      delete st.busy[key];
      var open = logic.editorAfter(key, st, failed);
      st.renaming = open.renaming;
      st.newTopicFor = open.newTopicFor;
      if (st.renaming === null && st.newTopicFor === null) st.form = null;
      st.dirty = true;
      feedback(st.data);
      return load();
    });
  }

  function updateBadges() {
    var b = logic.countBadge(st.data ? st.data.waitingCount : 0);
    [$badge, $mobCount].forEach(function (el) { if (el) { el.textContent = b.text; el.hidden = b.hidden; } });
  }

  function edit(form, renaming, newTopicFor) {
    st.renaming = renaming;
    st.newTopicFor = newTopicFor;
    st.form = form;
    render();
    var input = form.querySelector('input');
    input.focus();
    input.select();
  }

  function endEdit() {
    st.form = null;
    st.renaming = null;
    st.newTopicFor = null;
    st.dirty = false;
    render();
  }

  // ── Rendering ────────────────────────────────────────────────────────────

  var compact = window.matchMedia('(max-width: 640px)');
  compact.addEventListener('change', function () { if (organizer && st.data) toolbar(st.data, st.data.windowControl); });

  function toolbar(d, control) {
    var amount = d ? d.sortPlan.moves.length + d.sortPlan.splitting : 0;
    $sortBtn.disabled = !control || !!st.busy.sort;
    $sortBtn.title = control ? logic.sortLabel(d.toSort, d.unsortedToMove, d.desktopCount) : NO_CONTROL_NOTE;
    var label = compact.matches ? 'Sort' : 'Review sort';
    $sortBtn.textContent = st.busy.sort ? logic.busyLabel('sort') : amount ? label + ' (' + amount + ')' : 'Sort windows';
    document.getElementById('contexts-search').placeholder = compact.matches ? 'Search' : 'Find a context, app or window';
    document.getElementById('contexts-new').disabled = !d;
    $showAllBtn.disabled = !control || !!st.busy.showAll;
    $showAllBtn.title = control ? 'Bring back every window Switchyard has hidden' : NO_CONTROL_NOTE;
    $showAllBtn.textContent = st.busy.showAll ? logic.busyLabel('showAll') : compact.matches ? 'Show all' : 'Show all windows';
    if (d) organizer.update(d);
  }

  var dismissed = '';
  function feedback(d) {
    var message = st.error || st.actionError;
    var failure = d && d.lastFailure;
    if (!message && failure && dismissed !== failure.at) message = logic.failureText(failure, Date.now());
    var box = document.getElementById('contexts-feedback');
    if (!message && !st.notice) { box.replaceChildren(); return; }
    var line = message ? h('div', 'ctx-error', message, { role: 'alert' }) : noticeLine();
    line.appendChild(button('×', 'link ctx-dismiss', 'dismiss', function () {
      if (failure) dismissed = failure.at;
      st.notice = st.error = st.actionError = '';
      box.replaceChildren();
    }, false, 'Dismiss'));
    box.replaceChildren(line);
  }

  function board(frag, d, control) {
    var filtered = organizer.filtered();
    var results = organizer.results(d);
    if (!filtered) {
      if (logic.needsSetup(d)) frag.appendChild(setupCard(d));
      if (d.contexts.length) add(frag, add(h('div', 'ctx-overview'), summary(d), needsYou(d, control)));
      if (desktopsUi) add(frag, desktopsUi.section(d, control));
      if (d.suggestions.length && suggestionsUi) frag.appendChild(suggestionsUi.section(d, control, control ? '' : NO_CONTROL_NOTE));
    }
    if (results.contexts.length) frag.appendChild(cards(d, control, results.contexts));
    if (results.unsorted.length || (dragUi && !filtered && d.contexts.length)) {
      frag.appendChild(unsortedSection(d, results.unsorted));
    }
    if (filtered && !results.contexts.length && !results.unsorted.length) {
      frag.appendChild(h('div', 'ctx-note', organizer.searching() ? 'No matching contexts or windows.' : 'All windows have a context.'));
    }
    if (filtered) return;
    if (control && d.desktopMode !== 'desktops') frag.appendChild(h('div', 'ctx-foot ctx-muted', d.desktopNote || ONE_DESKTOP_NOTE));
    if (d.desktopMode === 'desktops') add(frag, autoTidyToggle(d), layoutsUi && layoutsUi.section(d, control));
  }

  // A running server can serve updated files before it knows the new organizer route.
  function readOnlyBoard(frag, d) {
    $view.querySelector('.ctx-toolbar').hidden = true;
    var list = h('div', 'ctx-cards');
    d.contexts.forEach(function (c) {
      var card = add(h('article', 'ctx-card'), h('strong', 'ctx-w-label', c.name), h('span', 'ctx-muted', logic.desktopLabel(c)));
      c.windows.forEach(function (w) { card.appendChild(h('div', 'ctx-w-label', logic.windowLabel(w))); });
      list.appendChild(card);
    });
    add(frag, add(h('section', 'ctx-setup ctx-offline'), h('strong', null, 'View only'),
      h('span', null, 'Restart the Switchyard server and reload this page to organize windows.')), list);
  }

  function render() {
    if (!$view.classList.contains('active') && st.loaded && $body.firstChild) {
      st.dirty = true;
      return;
    }
    st.dirty = false;
    var focusKey = $view.contains(document.activeElement) ? document.activeElement.getAttribute('data-fk') : null; // the notice's Undo too
    var scroll = $body.scrollTop;
    var strip = $body.querySelector('.ctx-desk-grid');
    var left = strip ? strip.scrollLeft : 0;
    var frag = document.createDocumentFragment();
    var d = st.data;
    var control = !!(d && d.windowControl);
    if (organizer) toolbar(d, control);
    feedback(d);
    if (!st.loaded) frag.appendChild(h('div', 'ctx-note', 'Loading contexts…'));
    else if (d && !organizer) readOnlyBoard(frag, d);
    else if (d) board(frag, d, control);
    else {
      var note = logic.noDataNote(st.error || st.actionError);
      if (note) frag.appendChild(h('div', 'ctx-note', note));
      frag.appendChild(button('Try again', '', 'retry', load));
    }
    $body.replaceChildren(frag);
    $body.scrollTop = scroll;
    var nextStrip = $body.querySelector('.ctx-desk-grid');
    if (nextStrip && left) nextStrip.scrollLeft = left;
    var again = focusKey && $view.querySelector('[data-fk="' + CSS.escape(focusKey) + '"]');
    if (again && !again.disabled) again.focus({ preventScroll: true });
  }

  // editing(on) holds re-renders while a window is dragged, the way an open picker does.
  var uiDeps = { render: render, undoMove: undoMove, moveResult: moveResult, h: h, add: add, button: button, act: act, request: request, busy: st.busy, appIcon: appIcon, dot: dot, isSystemWindow: isSystemWindow, data: function () { return st.data; },
    editing: function (on) { st.picking = on ? 'drag' : null; if (!on && st.dirty && !isEditing()) endEdit(); } };
  var organizer = window.MCOrganizer ? window.MCOrganizer(uiDeps) : null;
  var dragUi = uiDeps.drag = window.MCDragDrop ? window.MCDragDrop(uiDeps) : null;
  var newContextUi = window.MCNewContext ? window.MCNewContext(uiDeps) : null;
  var layoutsUi = window.MCLayouts ? window.MCLayouts(uiDeps) : null;
  var desktopsUi = window.MCDesktops ? window.MCDesktops(uiDeps) : null;
  var suggestionsUi = window.MCSuggestions ? window.MCSuggestions(uiDeps) : null;

  function noticeLine() {
    var f = st.followUp;
    var line = h('div', 'ctx-ok', st.notice, { role: 'status' });
    if (f && f.go) line.appendChild(button('Go', 'link', 'go', function () {
      act('switch:' + f.go.id, function () { return api.switchTo(f.go.id); }, f.go.name);
    }));
    if (f) line.appendChild(button(f.label, 'link', 'followup', function () { act(f.key, f.run, f.name); }));
    return line;
  }

  function autoTidyToggle(d) {
    var label = h('label', 'ctx-foot ctx-muted ctx-toggle');
    var box = h('input', 'ctx-switch', null, { type: 'checkbox', role: 'switch', 'data-fk': 'auto-tidy' });
    box.checked = d.autoTidy;
    box.addEventListener('change', function () {
      act('autoTidy', function () { return api.setAutoTidy(box.checked).then(function () { return { notice: box.checked ? 'Sort and Move tidy the desktops they change' : 'Only Tidy lays out windows now' }; }); });
    });
    return add(label, box, h('span', 'ctx-toggle-name', 'Auto-tidy'),
      h('span', 'ctx-toggle-hint', 'Lay out each desktop after Sort and Move'));
  }

  // First run, and any time a step is still open: what Switchyard does and what to do next.
  function setupCard(d) {
    if (d.contexts.length) return add(h('section', 'ctx-setup ctx-offline'),
      h('strong', null, 'Mac app offline'),
      h('span', null, 'Open Switchyard on your Mac to control windows. Check Accessibility in Privacy & Security if it stays offline.'));
    var card = h('section', 'ctx-setup', null, { 'aria-label': 'Getting started' });
    add(card,
      h('h2', 'ctx-setup-title', 'Keep each project’s windows together'),
      h('p', 'ctx-setup-lead', 'A context groups the apps and windows you use for a project.'));
    var list = h('ol', 'ctx-steps');
    logic.setupSteps(d).forEach(function (s, i) {
      var li = h('li', 'ctx-step' + (s.done ? ' done' : ''));
      var body = h('div', 'ctx-step-body');
      add(body, h('div', 'ctx-step-title', s.title), h('div', 'ctx-step-text', s.text));
      add(li, h('span', 'ctx-step-mark', s.done ? '\u2713' : String(i + 1), { 'aria-hidden': 'true' }), body,
        h('span', 'ctx-step-state', s.done ? 'Done' : 'To do'));
      list.appendChild(li);
    });
    add(card, list);
    return card;
  }

  function stat(value, label) {
    var s = h('span', 'ctx-stat');
    add(s, h('b', null, value), document.createTextNode(label));
    return s;
  }

  function summary(d) {
    var live = d.contexts.filter(function (c) { return c.status !== 'parked'; });
    var agentCount = live.reduce(function (n, c) { return n + c.agents.length; }, 0);
    var cost = 0, hasCost = false;
    d.contexts.forEach(function (c) {
      c.agents.forEach(function (a) { if (a.costToday != null) { cost += a.costToday; hasCost = true; } });
    });
    var el = h('div', 'ctx-summary');
    add(el,
      stat(String(d.contexts.length), d.contexts.length === 1 ? ' context' : ' contexts'),
      stat(String(agentCount), agentCount === 1 ? ' agent' : ' agents'),
      stat(String(d.waitingCount), ' waiting on you'),
      stat(hasCost ? money(cost) : '\u2014', ' today'));
    return el;
  }

  function needsYou(d, control) {
    var waiting = d.contexts.filter(function (c) { return c.status === 'waiting'; });
    if (!waiting.length) return null;
    var box = h('section', 'ctx-needs', null, { 'aria-label': 'Needs you' });
    add(box, h('span', 'ctx-section-title', 'Needs you'));
    waiting.forEach(function (c) {
      var agent = c.agents.filter(function (a) { return a.status === 'waiting'; })[0];
      var line = h('div', 'ctx-needs-row');
      var text = h('span', 'ctx-needs-text');
      add(text, h('b', null, c.name));
      if (agent && agent.lastAction && !/needs your input/i.test(agent.lastAction)) text.appendChild(document.createTextNode(' \u00B7 ' + agent.lastAction));
      add(line, text,
        button('Jump', 'primary', 'jump:' + c.id, function () {
          act('switch:' + c.id, function () { return api.switchTo(c.id); }, c.name);
        }, !control || !!st.busy['switch:' + c.id], control ? '' : NO_CONTROL_NOTE));
      box.appendChild(line);
    });
    return box;
  }

  // One compact card per context, in desktop order (Desktop 1…N, as in Mission Control).
  // A deleted context's open list is forgotten, so ids never pile up in st.expanded.
  function pruneExpanded(d) {
    var live = {};
    d.contexts.forEach(function (c) { live[c.id] = true; });
    Object.keys(st.expanded).forEach(function (id) { if (!live[id]) delete st.expanded[id]; });
  }

  function cards(d, control, results) {
    pruneExpanded(d);
    var grid = h('div', 'ctx-cards');
    logic.byDesktop(results).forEach(function (c) { grid.appendChild(contextCard(c, d, control)); });
    return grid;
  }

  function contextCard(c, d, control) {
    var parked = c.status === 'parked';
    var active = d.activeContextId === c.id;
    var card = h('article', 'ctx-card' + (parked ? ' parked' : '') + (active ? ' active' : ''), null, { 'aria-label': c.name });
    if (control && !parked && dragUi) dragUi.card(card, c);
    var head = h('div', 'ctx-card-head');
    add(head, dot(c.color), st.renaming === 'ctx:' + c.id ? st.form : contextName(c), pill(c.status));
    var meta = desktopsUi.cardMeta(c, d);
    if (!parked && c.desktop != null && layoutsUi && d.layouts.length) meta.appendChild(layoutsUi.cardSelect(c, d));
    var actions = c.agents.map(function (a) { return a.name + (a.lastAction ? ' · ' + a.lastAction : ''); }).join('\n');
    var agents = c.agents.length ? h('div', 'ctx-card-agents', logic.agentSummary(c), { title: actions }) : null;
    add(card, head, meta, agents);

    var wins = h('ul', 'ctx-card-wins');
    if (parked) {
      var saved = c.parkedWindowCount;
      wins.appendChild(noteRow(saved ? 'Tabs saved for ' + saved + (saved === 1 ? ' window' : ' windows') : 'No saved browser tabs'));
    }
    if (c.windows.length) {
      var moveTo = logic.moveItems(d.contexts, c.id);
      var home = c.desktop != null ? c.desktop : d.activeDesktop;
      var list = logic.visibleWindows(c.windows, !!st.expanded[c.id] || organizer.filtered() || organizer.selecting());
      list.shown.forEach(function (w) { wins.appendChild(windowLine(w, moveTo, home, c)); });
      if (!organizer.filtered() && !organizer.selecting() && (list.more || list.collapsible)) wins.appendChild(moreRow(c, list.more));
      var stray = logic.strayHint(c);
      if (stray && !parked && !organizer.filtered()) wins.appendChild(add(noteRow(stray), button('Move here', 'link', 'gather:' + c.id, function () {
        act('gather:' + c.id, function () { return api.gather(c.id); }, c.name);
      }, !control || !!st.busy['gather:' + c.id])));
    } else if (!parked) {
      wins.appendChild(noteRow(control ? 'Drop a window here' : 'No windows yet'));
    }
    add(card, wins, organizer.selecting() ? null : cardActions(c, control, parked));
    return card;
  }

  function removeButton(c) {
    var key = 'remove:' + c.id;
    var b = button('Remove', 'ctx-remove', key, function () {
      if (!window.confirm(logic.removePrompt(c))) return;
      act(key, function () {
        return api.remove(c.id, c.parkedWindowCount).then(function () {
          delete st.expanded[c.id];
          return { notice: 'Removed ' + c.name + '. Its windows stayed open.' };
        });
      });
    }, !!st.busy[key]);
    b.setAttribute('aria-label', 'Remove context ' + c.name);
    return b;
  }

  function cardActions(c, control, parked) {
    var acts = h('div', 'ctx-acts');
    var tip = control ? '' : NO_CONTROL_NOTE;
    if (parked) {
      acts.appendChild(removeButton(c));
      acts.appendChild(button(st.busy['restore:' + c.id] ? logic.busyLabel('restore') : 'Restore', 'primary', 'restore:' + c.id, function () {
        act('restore:' + c.id, function () { return api.restore(c.id); }, c.name);
      }, !control || !!st.busy['restore:' + c.id], tip));
      return acts;
    }
    return add(acts,
      button(st.busy['park:' + c.id] ? logic.busyLabel('park') : 'Park', '', 'park:' + c.id, function () {
        if (!window.confirm('Park “' + c.name + '”? Switchyard will save and close its restorable Chrome windows. Other apps will stay open.')) return;
        act('park:' + c.id, function () {
          return api.park(c.id).then(function (res) {
            return { notice: 'Parked ' + c.name + (res.parkedWindows ? '. Saved tabs for ' + res.parkedWindows + ' Chrome window' + (res.parkedWindows === 1 ? '.' : 's.') : '. No browser tabs were closed.') };
          });
        }, c.name);
      }, !control || !!st.busy['park:' + c.id], tip || 'Save and close restorable Chrome windows'),
      c.desktop != null ? button(st.busy['tidy:' + c.id] ? logic.busyLabel('tidy') : 'Tidy', '', 'tidy:' + c.id, function () {
        act('tidy:' + c.id, function () { return api.tidy(c.id).then(tidyResult); });
      }, !control || !!st.busy['tidy:' + c.id], tip || 'Lay out every window on Desktop ' + c.desktop) : null,
      removeButton(c),
      button(st.busy['switch:' + c.id] ? logic.busyLabel('switch') : 'Switch', 'primary', 'switch:' + c.id, function () {
        act('switch:' + c.id, function () { return api.switchTo(c.id); }, c.name);
      }, !control || !!st.busy['switch:' + c.id], tip || 'Show this context\u2019s windows and hide the others'));
  }

  function tidyResult(res) {
    var undo = res.windows > 0
      ? { label: 'Undo tidy', key: 'undoTidy', run: function () { return api.undoTidy(res.desktop); } } : null;
    return { notice: logic.tidyText(res), followUp: undo };
  }

  function undoMove(res) {
    if (!res || !res.undoId) return null;
    return { label: 'Undo', key: 'undoMove', run: function () {
      return api.undoMove(res.undoId).then(function (result) {
        return { notice: result.moving ? 'Returning windows to their original desktops…' : 'Move undone.' };
      });
    } };
  }

  function moveResult(res, target, count) {
    var undo = undoMove(res);
    if (undo && res.moving && target && target.id !== logic.UNSORTED_ID) undo.go = target;
    var name = target ? target.name : 'Unsorted';
    var text = count > 1 ? 'Moved ' + count + ' windows to ' + name : logic.moveResultText(res, name);
    return { notice: res.moving ? text.replace(/^Moved /, 'Moving ') : text, followUp: undo };
  }

  function letterIcon(w) {
    return h('span', 'ctx-app-icon', (w.app.trim()[0] || '?').toUpperCase(), { role: 'img', title: w.app, 'aria-label': w.app });
  }

  // The app's real icon (uploaded by the Mac app); its first letter when the server has none.
  function appIcon(w) {
    if (!w.bundleId || st.noIcon[w.bundleId]) return letterIcon(w);
    var img = h('img', 'ctx-app-img', null, {
      src: '/api/contexts/icons/' + encodeURIComponent(w.bundleId), alt: w.app, title: w.app, width: '16', height: '16',
    });
    img.addEventListener('error', function () {
      st.noIcon[w.bundleId] = true;
      if (img.parentNode) img.parentNode.replaceChild(letterIcon(w), img);
    });
    return img;
  }

  // The title is a button: it brings this one window to the front.
  function windowTitle(w, activeDesktop, unsorted, project) {
    var key = 'focus:' + w.key;
    var b = organizer.selecting() ? h('span', 'ctx-w-text') :
      h('button', 'ctx-w-text', null, { type: 'button', 'data-fk': key, title: logic.windowTip(w) });
    var parts = logic.windowParts(w, project);
    b.appendChild(h('span', 'ctx-w-label', parts.text));
    if (parts.tabs) b.appendChild(h('span', 'ctx-w-tabs', '\u00B7 ' + parts.tabs));
    var place = logic.windowPlace(w, activeDesktop, unsorted);
    var tag = logic.placeTag(w, activeDesktop);
    if (tag) b.appendChild(h('span', 'ctx-w-place', tag, { title: place }));
    if (organizer.selecting()) return add(h('label', 'ctx-pick-row'), organizer.checkbox(w), appIcon(w), b);
    b.disabled = !st.data.windowControl;
    b.prepend(h('span', 'sr-only', 'Focus ' + w.app));
    if (place) b.setAttribute('aria-description', place);
    b.addEventListener('click', function () { act(key, function () { return api.focusWindow(w.key); }); });
    return b;
  }

  // "+ 3 more" / "Show less": the rest of a long list, kept open across re-renders.
  function moreRow(c, more) {
    var li = h('li', 'ctx-w ctx-w-more');
    li.appendChild(button(more ? '+ ' + more + ' more' : 'Show less', 'link', 'more:' + c.id, function () {
      if (more) st.expanded[c.id] = true; else delete st.expanded[c.id];
      render();
    }));
    return li;
  }

  function noteRow(text) {
    var li = h('li', 'ctx-w ctx-w-note');
    li.appendChild(h('span', 'ctx-w-text', text));
    return li;
  }

  function windowLine(w, moveTo, activeDesktop, c) {
    var li = h('li', 'ctx-w');
    if (organizer.selecting()) return add(li, windowTitle(w, activeDesktop, false, c.name));
    if (st.renaming === w.key || st.newTopicFor === w.key) return add(li, st.form);
    if (dragUi && st.data.windowControl) dragUi.source(li, w, { id: c.id, name: c.name }, logic.windowLabel(w));
    var acts = h('span', 'ctx-w-acts');
    if (logic.canRename(w)) {
      var rename = button('', 'link ctx-w-rename', 'rename:' + w.key, function () {
        edit(renameForm(w), w.key, null);
      }, !st.data.windowControl, 'Rename this Chrome window');
      rename.setAttribute('aria-label', 'Rename ' + logic.windowLabel(w));
      acts.appendChild(rename);
    }
    acts.appendChild(movePicker(w, logic.windowLabel(w), moveTo));
    return add(li, appIcon(w), windowTitle(w, activeDesktop, false, c.name), acts);
  }

  // Move a sorted window to another context, or back to Unsorted. Either way it is the owner's choice.
  function pickerClosed() {
    st.picking = null;
    // Finish the outside click before replacing the row it landed on.
    setTimeout(function () { if (st.dirty && !isEditing()) render(); }, 0);
  }

  function movePicker(w, text, moveTo) {
    var key = 'move:' + w.key;
    var picker = window.MCPicker.create({
      ariaLabel: 'Move ' + text + ' to another context',
      fk: key,
      disabled: !st.data.windowControl || !!st.busy[key],
      label: st.busy[key] ? logic.busyLabel('move') : 'Move',
      items: moveTo,
      onOpen: function () { st.picking = w.key; },
      onClose: pickerClosed,
      onPick: function (id) {
        var target = moveTo.filter(function (it) { return it.id === id; })[0];
        act(key, function () {
          return api.move([w.key], id === logic.UNSORTED_ID ? null : id)
            .then(function (res) { return moveResult(res, target); });
        }, target ? target.name : '');
      },
      onNew: function () { edit(newTopicForm(w), null, w.key); },
    });
    picker.className += ' ctx-w-move';
    return picker;
  }

  // The context name is a button: click it to rename the context in place.
  function contextName(c) {
    var b = h('button', 'ctx-name-text', c.name, { type: 'button', title: 'Rename ' + c.name, 'aria-label': 'Rename ' + c.name });
    b.addEventListener('click', function () { edit(contextNameForm(c), 'ctx:' + c.id, null); });
    return b;
  }

  function contextNameForm(c) {
    var form = h('form', 'ctx-inline-form ctx-name-form');
    var input = h('input', 'ctx-input', null, { type: 'text', maxlength: '60', 'aria-label': 'Context name' });
    input.value = c.name;
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = input.value.trim();
      if (!name || name === c.name) return endEdit();
      act('renameContext:' + c.id, function () { return api.renameContext(c.id, name); }, name);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); endEdit(); }
    });
    add(form, input, button('Save', 'primary', 'save-context', function () { form.requestSubmit(); }),
      button('Cancel', '', 'cancel-context', endEdit));
    return form;
  }

  function renameForm(w) {
    var form = h('form', 'ctx-inline-form');
    var input = h('input', 'ctx-input', null, {
      type: 'text', value: w.name || '', maxlength: '60', 'aria-label': 'Chrome window name',
    });
    input.value = w.name || logic.shortTitle(w.title);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = input.value.trim();
      if (!name) return;
      act('name:' + w.key, function () { return api.nameWindow(w.key, name); });
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); endEdit(); }
    });
    add(form, input,
      button('Save', 'primary', 'save-name', function () { form.requestSubmit(); }),
      button('Cancel', '', 'cancel-name', endEdit));
    return form;
  }

  // Unsorted: one tidy list, each window with the same assign picker.
  function unsortedSection(d, windows) {
    var box = h('section', 'ctx-unsorted-box' + (d.unsorted.length ? '' : ' ctx-unsorted-empty'), null, { 'aria-label': 'Unsorted windows' });
    if (dragUi && d.windowControl) dragUi.unsorted(box);
    var system = windows.filter(isSystemWindow);
    var shown = st.showSystem || organizer.searching() ? windows : windows.filter(function (w) { return !isSystemWindow(w); });
    var head = h('div', 'ctx-unsorted-head');
    var count = logic.unsortedCountText(shown.length);
    add(head, h('span', 'ctx-section-title', 'Unsorted'), count ? h('span', 'ctx-muted', count) : null);
    box.appendChild(head);

    var list = h('ul', 'ctx-unsorted-list');
    var items = logic.moveItems(d.contexts, null).filter(function (item) { return item.id !== logic.UNSORTED_ID; });
    shown.forEach(function (w) { list.appendChild(unsortedWindow(w, d, items)); });
    if (!shown.length) list.appendChild(noteRow('Nothing to sort.'));
    box.appendChild(list);
    if (system.length && !organizer.searching()) {
      box.appendChild(button(st.showSystem
        ? 'Hide system windows'
        : 'Show ' + system.length + ' system ' + (system.length === 1 ? 'window' : 'windows'),
      'link ctx-system-toggle', 'system-toggle', function () {
        st.showSystem = !st.showSystem;
        render();
      }));
    }
    return box;
  }

  function unsortedWindow(w, d, items) {
    var li = h('li', 'ctx-w');
    var text = logic.windowLabel(w);
    if (organizer.selecting()) return add(li, windowTitle(w, d.activeDesktop, true));
    if (st.newTopicFor === w.key || st.renaming === w.key) return add(li, st.form);
    if (dragUi && d.windowControl) dragUi.source(li, w, null, text);
    add(li, appIcon(w), windowTitle(w, d.activeDesktop, true));
    var acts = add(h('span', 'ctx-w-acts ctx-w-acts-always'), window.MCPicker.create({
      ariaLabel: 'Assign ' + text + ' to a context',
      fk: 'assign:' + w.key,
      disabled: !d.windowControl || !!st.busy['assign:' + w.key],
      label: st.busy['assign:' + w.key] ? logic.busyLabel('assign') : 'Assign to\u2026',
      items: items,
      suggestedId: logic.suggestedContextId(w, d.contexts, d.suggestions),
      onOpen: function () { st.picking = w.key; },
      onClose: pickerClosed,
      onPick: function (id) {
        var target = items.filter(function (it) { return it.id === id; })[0];
        act('assign:' + w.key, function () { return api.move([w.key], id).then(function (res) { return moveResult(res, target); }); });
      },
      onNew: function () { edit(newTopicForm(w), null, w.key); },
    }));
    return add(li, acts);
  }

  function newTopicForm(w) {
    var form = h('form', 'ctx-inline-form');
    var input = h('input', 'ctx-input', null, {
      type: 'text', maxlength: '40', placeholder: 'Context name', 'aria-label': 'New context name',
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = input.value.trim();
      if (!name) return;
      act('assign:' + w.key, function () {
        return api.create(name).then(function (id) {
          return api.move([w.key], id).then(function (res) { return moveResult(res, { id: id, name: name }); },
            function (err) { throw new Error('Created ' + name + '. ' + err.message); });
        });
      });
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); endEdit(); }
    });
    add(form, input,
      button('Create', 'primary', 'create-topic', function () { form.requestSubmit(); }),
      button('Cancel', '', 'cancel-topic', endEdit));
    return form;
  }

  // ── Sort button ──────────────────────────────────────────────────────────

  if ($sortBtn && organizer) $sortBtn.addEventListener('click', organizer.sort);
  var $newBtn = document.getElementById('contexts-new');
  if ($newBtn && newContextUi) $newBtn.addEventListener('click', newContextUi.open);
  if ($showAllBtn) {
    $showAllBtn.addEventListener('click', function () {
      act('showAll', function () { return api.showAll(); });
    });
  }

  // ── View switching (desktop header tabs and mobile bottom tab) ───────────

  var pollTimer = null;

  var VIEW_KEY = 'switchyard_view';

  function savedView() {
    try { return localStorage.getItem(VIEW_KEY) === 'activity' ? 'overview' : 'contexts'; } catch (e) { return 'contexts'; }
  }

  function setView(name) {
    var on = name === 'contexts';
    try { localStorage.setItem(VIEW_KEY, on ? 'contexts' : 'activity'); } catch (e) {}
    if (on === $view.classList.contains('active')) return;
    document.body.classList.toggle('view-contexts', on);
    $view.classList.toggle('active', on);
    if ($headTab) { $headTab.classList.toggle('active', on); $headTab.setAttribute('aria-pressed', String(on)); }
    if ($headOverview) { $headOverview.classList.toggle('active', !on); $headOverview.setAttribute('aria-pressed', String(!on)); }
    if (typeof window.MCSetMobileTabName === 'function') window.MCSetMobileTabName(on ? 'contexts' : 'agents');
    clearInterval(pollTimer);
    pollTimer = null;
    if (on) {
      if (st.dirty) render();
      load();
      // Fallback for missed WebSocket messages.
      pollTimer = setInterval(function () { if (!document.hidden && !isEditing()) load(); }, 30000);
    } else {
      fetchUsage();
      if (typeof scrollTimelineToBottom === 'function') scrollTimelineToBottom(); // it could not scroll while hidden
    }
  }

  if ($headTab) $headTab.addEventListener('click', function () { setView('contexts'); });
  if ($headOverview) $headOverview.addEventListener('click', function () { setView('overview'); });

  // Public hooks used by app.js.
  window.MCContexts = {
    setView: setView,
    // `contexts` WebSocket message: use its payload if it has the right shape, else refetch.
    onMessage: function (msg) {
      if (msg && msg.data && Array.isArray(msg.data.contexts)) { replies.pushed(); setData(normalize(msg.data)); }
      else load();
    },
  };

  // Contexts is home. Restore the last chosen view (default: contexts).
  var first = savedView();
  if (first === 'contexts') {
    // Markup starts in the Contexts view; just start polling and load.
    pollTimer = setInterval(function () { if (!document.hidden && !isEditing()) load(); }, 30000);
    load();
  } else {
    setView('overview');
    load();
  }
})();
