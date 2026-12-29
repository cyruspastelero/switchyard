// The Contexts toolbar stays mounted while snapshots replace the board underneath it.
(function (root) {
  'use strict';

  root.MCOrganizer = function (deps) {
    var h = deps.h, add = deps.add, button = deps.button;
    var logic = root.MCContextsLogic, api = root.MCContextsApi.api;
    var search = document.getElementById('contexts-search');
    var unsorted = document.getElementById('contexts-unsorted');
    var select = document.getElementById('contexts-select');
    var bar = document.getElementById('window-selection');
    var target = document.getElementById('selection-target');
    var move = document.getElementById('selection-move');
    var count = document.getElementById('selected-count');
    var selected = new Set();
    var onlyUnsorted = false;
    var destinations = '';

    function filter() {
      document.getElementById('contexts-body').scrollTop = 0;
      deps.render();
    }

    search.addEventListener('input', filter);
    search.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      if (search.value) { search.value = ''; filter(); } else search.blur();
    });
    unsorted.addEventListener('click', function () {
      onlyUnsorted = !onlyUnsorted;
      unsorted.setAttribute('aria-pressed', String(onlyUnsorted));
      filter();
    });

    function selecting(on) {
      bar.hidden = !on;
      select.setAttribute('aria-pressed', String(on));
      select.textContent = on ? 'Cancel' : 'Select windows';
      selected.clear();
      target.value = '';
    }

    select.addEventListener('click', function () { selecting(bar.hidden); deps.render(); });
    target.addEventListener('change', updateCount);
    move.addEventListener('click', function () {
      var keys = keysToMove();
      if (!keys.length || !target.value) return;
      var id = destination();
      var ctx = deps.data().contexts.find(function (c) { return c.id === id; });
      deps.act('move:selection', function () {
        return api.move(keys, id).then(function (res) {
          selecting(false);
          return deps.moveResult(res, ctx, keys.length);
        });
      });
    });

    function destination() { return target.value === logic.UNSORTED_ID ? null : target.value; }
    function keysToMove() { return logic.selectedKeys(deps.data(), Array.from(selected), destination()); }
    function updateCount() {
      var n = keysToMove().length;
      count.textContent = selected.size ? selected.size + ' selected' : 'Select windows to move';
      move.textContent = deps.busy['move:selection'] ? 'Moving…' : n && target.value ? 'Move ' + n : 'Move';
      move.disabled = !n || !target.value || !!deps.busy['move:selection'];
      target.disabled = select.disabled = !!deps.busy['move:selection'];
    }

    function update(d) {
      var n = d.unsorted.filter(function (w) { return !deps.isSystemWindow(w); }).length;
      unsorted.textContent = 'Unsorted ' + n;
      select.disabled = !d.windowControl || !(d.unsorted.length || d.contexts.some(function (c) { return c.windows.length; }));
      if (bar.hidden) return;
      if (select.disabled) { selecting(false); return; }
      selected = new Set(logic.selectedKeys(d, Array.from(selected), ''));
      var options = logic.moveItems(d.contexts, null);
      var signature = JSON.stringify(options);
      if (signature !== destinations) {
        destinations = signature;
        var previous = target.value;
        target.replaceChildren(h('option', null, 'Move to…', { value: '' }));
        options.forEach(function (o) {
          var name = o.id === logic.UNSORTED_ID ? o.name : o.name + ' · ' + o.meta;
          target.appendChild(h('option', null, name, { value: o.id }));
        });
        target.value = options.some(function (o) { return o.id === previous; }) ? previous : '';
      }
      updateCount();
    }

    function checkbox(w) {
      var box = h('input', 'ctx-pick-window', null, {
        type: 'checkbox', 'data-fk': 'pick:' + w.key, 'aria-label': 'Select ' + logic.windowLabel(w),
      });
      box.checked = selected.has(w.key);
      box.disabled = !!deps.busy['move:selection'];
      box.addEventListener('change', function () {
        if (box.checked) selected.add(w.key); else selected.delete(w.key);
        updateCount();
      });
      return box;
    }

    function sortResult(res) {
      if (res.splitting) return { notice: 'Separating terminal tabs before moving windows…' };
      if (res.toMove) return { notice: 'Moving ' + res.toMove + (res.toMove === 1 ? ' window' : ' windows') + ' between desktops…' };
      return { notice: res.sorted ? 'Updated project assignments.' : 'Windows are already sorted.' };
    }

    function reviewRow(move, windows, contexts) {
      var w = windows.get(move.windowKey);
      var ctx = contexts.get(move.contextId);
      var name = ctx ? ctx.name : 'Shared';
      var where = 'Desktop ' + move.from + ' → Desktop ' + move.desktop + ' · ' + name;
      var row = h('li', 'review-row');
      return add(row, w && deps.appIcon(w), add(h('div'),
        h('strong', null, w ? logic.windowLabel(w) : 'Window'),
        h('div', 'review-route', where),
        h('div', 'ctx-muted', move.reason || 'Unsorted window on a project desktop')));
    }

    function sort() {
      var data = deps.data(), plan = data.sortPlan;
      function confirmSort() {
        return deps.act('sort', function () { return api.sort(plan.revision).then(sortResult); });
      }
      if (!plan.moves.length && !plan.splitting) return confirmSort();
      var windows = new Map(), contexts = new Map();
      function remember(w) { windows.set(w.key, w); }
      data.unsorted.forEach(remember);
      data.contexts.forEach(function (c) { contexts.set(c.id, c); c.windows.forEach(remember); });
      var dialog = h('dialog', 'nc-dialog sort-review', null, { 'aria-labelledby': 'review-title' });
      var list = h('ul', 'review-list');
      plan.moves.forEach(function (m) { list.appendChild(reviewRow(m, windows, contexts)); });
      var cancel = button('Cancel', '', 'cancel-sort', function () { dialog.close(); });
      var run = button('Sort windows', 'primary', 'confirm-sort', function () { dialog.close(); confirmSort(); });
      var split = plan.splitting === 1 ? '1 terminal tab' : plan.splitting + ' terminal tabs';
      add(dialog, h('h2', 'nc-title', 'Review window moves', { id: 'review-title' }),
        plan.splitting ? h('p', null, 'Switchyard will separate ' + split + ' and sort the new windows too.') : null,
        list, h('p', 'ctx-muted', 'Leave the mouse still while Switchyard moves windows. Press Esc to stop.'),
        add(h('div', 'nc-foot'), cancel, run));
      dialog.addEventListener('close', function () { dialog.remove(); });
      document.body.appendChild(dialog);
      dialog.showModal();
    }

    return {
      update: update, checkbox: checkbox, sort: sort,
      selecting: function () { return !bar.hidden; },
      filtered: function () { return !!search.value.trim() || onlyUnsorted; },
      searching: function () { return !!search.value.trim(); },
      results: function (d) { return logic.search(d, search.value, onlyUnsorted); },
    };
  };
})(window);
