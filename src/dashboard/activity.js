// ── Switchyard Dashboard: activity ───────────────────────────────────────
// Copyright 2026 Cyrus David Pastelero. Apache-2.0 License.
//
// Agents panel (tree hierarchy) and missions panel.
// Classic scripts sharing one global scope, loaded in order: core.js, activity.js, usage.js, app.js.

'use strict';

// ── Agents panel (tree hierarchy) ──────────────────────────────────────────

// Clean display name: strip UUIDs, show meaningful label
function agentDisplayName(agent) {
  // Prefer server-derived name (from agent-tracker.ts)
  if (agent.name) return agent.name;
  // Use project folder from cwd
  if (agent.cwd) {
    var project = agent.cwd.split('/').filter(Boolean).pop();
    if (project) return project;
  }
  // Subagent with readable agent_id
  var aid = agent.agent_id || '';
  if (aid && !isMainAgentId(aid) && aid.length <= 16) return aid;
  if (aid && !isMainAgentId(aid)) return 'Sub-' + aid.slice(0, 8);
  // Main agent without cwd — just show "Agent"
  return 'Agent';
}

// The agent's display name for a raw agent_id (timeline, filter chip); the raw id when no agent matches.
function agentLabelFor(agentId) {
  var agent = state.agents.find(function (a) { return a.agent_id === agentId || a.id === agentId; });
  return agent ? agentDisplayName(agent) : agentId;
}

// The main agent's name for a session id (usage panel); a short id when the session has no known agent.
function sessionLabelFor(sessionId) {
  var agents = state.agents.filter(function (a) { return a.session_id === sessionId; });
  var main = agents.find(function (a) { return isMainAgentId(a.agent_id || ''); }) || agents[0];
  if (main) return agentDisplayName(main);
  return sessionId.length > 10 ? sessionId.slice(0, 8) + '..' : sessionId;
}

// Re-rendering a list replaces its rows. These keep keyboard focus on the same control of the same row.
function rememberRowFocus(list, attr) {
  var el = document.activeElement;
  if (!el || el === list || !list.contains(el)) return null;
  var row = el.closest('[' + attr + ']');
  var cls = (el.className || '').split(' ')[0];
  if (!row || !cls) return null;
  var index = Array.prototype.indexOf.call(row.querySelectorAll('.' + cls), el);
  return { key: row.getAttribute(attr), cls: cls, index: Math.max(0, index) };
}

function restoreRowFocus(list, attr, saved) {
  if (!saved) return;
  var rows = list.querySelectorAll('[' + attr + ']');
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].getAttribute(attr) !== saved.key) continue;
    var target = rows[i].querySelectorAll('.' + saved.cls)[saved.index];
    if (target) target.focus({ preventScroll: true });
    return;
  }
}

// Agent filter: 'active' (seen in the last 24 h, the default), 'idle' (same window), 'all'.
var RECENT_MS = 24 * 3600 * 1000;
var agentFilter = 'active';

function isRecentAgent(agent) {
  if (agent.status === 'active') return true;
  var seen = agent.last_seen_at ? new Date(agent.last_seen_at).getTime() : NaN;
  return !isNaN(seen) && Date.now() - seen < RECENT_MS;
}

function matchesAgentFilter(agent) {
  if (agentFilter === 'all') return true;
  if (agentFilter === 'idle') return agent.status === 'idle' && isRecentAgent(agent);
  return isRecentAgent(agent);
}

function isOpenMission(m) { return (m.status || 'queued') !== 'completed'; }

// Wire up filter buttons
var $agentFilters = document.getElementById('agent-filters');
var clearingAgents = false;
function clearOldAgents() {
  if (clearingAgents) return;
  if (!state.agents.some(function (a) { return a.status === 'disconnected'; })) {
    showToast('No disconnected agents');
    return;
  }
  if (!window.confirm('Remove disconnected agents? Their recorded events will stay in the timeline.')) return;
  clearingAgents = true;
  fetch('/api/agents/disconnected', { method: 'DELETE', credentials: 'include' })
    .then(function (res) {
      if (res.status === 401) { window.location.href = '/login'; return null; }
      if (!res.ok) throw new Error('Failed to clear disconnected agents.');
      return res.json();
    })
    .then(function (data) {
      if (!data) return;
      if (!state.connected) {
        handleMessage({ type: 'agents', data: state.agents.filter(function (a) { return a.status !== 'disconnected'; }) });
      }
      showToast('Removed ' + data.deleted + ' disconnected agent' + (data.deleted === 1 ? '' : 's'));
    })
    .catch(function () { showToast('Failed to clear disconnected agents.'); })
    .finally(function () { clearingAgents = false; });
}

if ($agentFilters) {
  $agentFilters.addEventListener('click', function (e) {
    if (e.target.closest('.agent-clear-btn')) {
      e.stopPropagation();
      clearOldAgents();
      return;
    }

    var btn = e.target.closest('.agent-filter-btn');
    if (!btn) return;
    e.stopPropagation();
    var filter = btn.getAttribute('data-filter');
    if (!filter) return;
    agentFilter = filter;
    state.focusedRow[0] = 0;
    $agentFilters.querySelectorAll('.agent-filter-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-filter') === filter);
    });
    renderAgents();
  });
}

// The server stores a main agent's agent_id as "<session>:main"; older rows have a bare "main".
function isMainAgentId(aid) {
  return aid === 'main' || /:main$/.test(aid);
}

function buildAgentTree() {
  var sessions = {};
  var orphans = [];
  state.agents.forEach(function (agent) {
    var sid = agent.session_id || '';
    var aid = agent.agent_id || 'main';
    if (!sid) { orphans.push(agent); return; }
    if (!sessions[sid]) sessions[sid] = { main: null, subs: [] };
    if (isMainAgentId(aid)) sessions[sid].main = agent;
    else sessions[sid].subs.push(agent);
  });
  return { sessions: sessions, orphans: orphans };
}

function copyAgentValue(value, notice) {
  function fallback() {
    var previous = document.activeElement;
    var text = document.createElement('textarea');
    text.value = value;
    text.style.position = 'fixed';
    text.style.opacity = '0';
    document.body.appendChild(text);
    var copied = false;
    try {
      text.select();
      copied = document.execCommand('copy');
    } catch (err) {
      copied = false;
    } finally {
      text.remove();
      if (previous && previous.focus) previous.focus({ preventScroll: true });
    }
    showToast(copied ? notice : 'Could not copy. Check clipboard permissions.');
  }
  if (!navigator.clipboard) return fallback();
  return navigator.clipboard.writeText(value).then(function () { showToast(notice); }, fallback);
}

function buildAgentRow(agent, isSub, isLast) {
  var statusClass = agent.status || 'active';
  var name = agentDisplayName(agent);
  var selected = (state.selectedAgentId === agent.id);
  var rowClass = 'agent-row' + (selected ? ' selected' : '') + (isSub ? ' subagent' : ' main-agent');

  var dotChar = STATUS_DOTS[statusClass] || STATUS_DOTS.disconnected;
  var dot = createEl('span', { className: 'agent-dot ' + statusClass, textContent: dotChar });
  var nameEl = createEl('span', { className: 'agent-name', textContent: name });
  var timeEl = createEl('span', { className: 'agent-time', textContent: timeAgo(agent.last_seen_at) });

  var topChildren = [dot, nameEl];

  // Sub-count badge (clickable toggle) for main agents with children
  if (!isSub && agent._subCount > 0) {
    var chevron = agent._sessionCollapsed ? '\u25B8' : '\u25BE'; // ▸ or ▾
    var toggleEl = createEl('span', {
      className: 'agent-sub-toggle',
      textContent: chevron + ' ' + agent._subCount + ' sub'
    });
    topChildren.push(toggleEl);
  }

  // Alert badges
  if (statusClass === 'active' && isAgentStuck(agent.id)) {
    topChildren.push(createEl('span', { className: 'agent-alert stuck', textContent: '! STUCK' }));
  } else if (isAgentLooping(agent.id)) {
    topChildren.push(createEl('span', { className: 'agent-alert loop', textContent: '! LOOP' }));
  } else if (typeof hasCorrectionSpiral === 'function' && hasCorrectionSpiral(agent.id)) {
    topChildren.push(createEl('span', { className: 'agent-alert spiral', textContent: '! SPIRAL' }));
  } else if (typeof hasErrorBurst === 'function' && hasErrorBurst(agent.id)) {
    topChildren.push(createEl('span', { className: 'agent-alert errors', textContent: '! ERRORS' }));
  } else if (typeof isMarathonSession === 'function' && isMarathonSession(agent.id)) {
    topChildren.push(createEl('span', { className: 'agent-alert marathon', textContent: 'MARATHON' }));
  }

  topChildren.push(timeEl);
  var topRow = createEl('div', { className: 'agent-row-top', tabIndex: 0 }, topChildren);
  // Keyboard: Enter/Space selects (the click bubbles to the list handler); right/left open and fold subagents.
  topRow.setAttribute('role', 'button');
  topRow.setAttribute('aria-pressed', String(selected));
  topRow.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      topRow.click();
    } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !isSub && agent._subCount > 0 &&
      (e.key === 'ArrowRight') === !!agent._sessionCollapsed) {
      e.preventDefault();
      toggleSessionCollapse(agent.session_id, true);
    }
  });
  var children = [topRow];

  // Show short project path (not full /Users/cyrus/...) when selected
  if (selected && agent.cwd) {
    var parts = agent.cwd.split('/').filter(Boolean);
    var shortCwd = parts.length > 2 ? '.../' + parts.slice(-2).join('/') : agent.cwd;
    children.push(createEl('div', { className: 'agent-activity cwd', textContent: shortCwd }));
  }

  // Live activity line — show current tool + target
  var currentAct = getAgentCurrentActivity(agent.id);
  var activity = '';
  if (statusClass === 'active' && isAgentStuck(agent.id)) {
    activity = 'no activity for ' + timeAgo(agent.last_seen_at) + ' — check terminal';
  } else if (currentAct && statusClass === 'active') {
    activity = currentAct.tool + (currentAct.target ? ' ' + currentAct.target : '');
  } else if (statusClass === 'idle') {
    activity = 'idle ' + timeAgo(agent.last_seen_at);
  } else if (agent.current_tool) {
    activity = agent.current_tool;
  }
  if (activity) {
    children.push(createEl('div', { className: 'agent-activity', textContent: activity }));
  }

  // Stats line — diff stats, files touched, session duration
  var diff = getAgentDiffStats(agent.id);
  var fileCount = getAgentFileCount(agent.id);
  var statParts = [];
  if (diff.added > 0 || diff.removed > 0) {
    statParts.push('+' + diff.added + ' -' + diff.removed);
  }
  if (fileCount > 0) {
    statParts.push(fileCount + ' file' + (fileCount !== 1 ? 's' : ''));
  }
  if (agent.first_seen_at) {
    statParts.push(elapsed(agent.first_seen_at));
  }
  if (statParts.length > 0) {
    children.push(createEl('div', { className: 'agent-stats', textContent: statParts.join('  ·  ') }));
  }

  var quickActions = createEl('div', { className: 'agent-quick-actions' });
  function copyAction(label, value, notice) {
    if (!value) return;
    var button = createEl('button', { className: 'agent-quick-btn', textContent: label });
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      copyAgentValue(value, notice);
    });
    quickActions.appendChild(button);
  }
  copyAction('Copy path', agent.cwd, 'Copied project path');
  copyAction('Copy ID', agent.session_id, 'Copied session ID');
  if (quickActions.childNodes.length) children.push(quickActions);

  // Store tooltip data for custom tooltip
  var tipParts = [];
  if (agent.name) tipParts.push('Name: ' + agent.name);
  tipParts.push('ID: ' + agent.id);
  if (agent.session_id) tipParts.push('Session: ' + agent.session_id);
  if (agent.cwd) tipParts.push('Path: ' + agent.cwd);
  if (agent.model) tipParts.push('Model: ' + agent.model);
  tipParts.push('Status: ' + statusClass);
  if (agent.current_tool) tipParts.push('Activity: ' + agent.current_tool);
  if (agent.current_mission_id) tipParts.push('Mission: ' + agent.current_mission_id);

  var row = createEl('div', { className: rowClass, 'data-agent-id': agent.id }, children);
  row.setAttribute('data-tooltip', tipParts.join('\n'));
  return row;
}

// Track collapsed sessions (persisted)
var SESSION_COLLAPSE_KEY = 'switchyard_session_collapsed';
var OLD_SESSION_COLLAPSE_KEY = 'mc_session_collapsed';
var collapsedSessions = {};
try {
  var saved = localStorage.getItem(SESSION_COLLAPSE_KEY) || localStorage.getItem(OLD_SESSION_COLLAPSE_KEY);
  if (saved) collapsedSessions = JSON.parse(saved);
} catch (e) {}

// Subagents start collapsed under a parent; a group with no parent row starts open.
function isSessionCollapsed(sid, hasMain) {
  if (sid in collapsedSessions) return !!collapsedSessions[sid];
  return hasMain;
}

function toggleSessionCollapse(sid, hasMain) {
  collapsedSessions[sid] = !isSessionCollapsed(sid, hasMain);
  try { localStorage.setItem(SESSION_COLLAPSE_KEY, JSON.stringify(collapsedSessions)); } catch (e) {}
  renderAgents();
}

function renderAgents() {
  // Show filtered count vs total
  var activeCount = state.agents.filter(isRecentAgent).length;
  var totalCount = state.agents.length;
  $agentsBadge.textContent = agentFilter === 'all' ? totalCount : activeCount + '/' + totalCount;
  $agentsBadge.title = activeCount + ' active in the last 24 h, ' + totalCount + ' in total';
  var savedFocus = rememberRowFocus($agentsList, 'data-agent-id');
  clearElement($agentsList);
  renderAgentRows();
  restoreRowFocus($agentsList, 'data-agent-id', savedFocus);
}

function renderAgentRows() {
  var activeCount = state.agents.filter(isRecentAgent).length;
  var totalCount = state.agents.length;

  if (state.agents.length === 0) {
    $agentsList.appendChild(emptyState('No agents yet', 'Start Claude Code in a project folder and it appears here. Run "switchyard install" once if it does not.'));
    return;
  }

  var tree = buildAgentTree();
  var sessionIds = Object.keys(tree.sessions);
  var visibleCount = 0;

  sessionIds.forEach(function (sid) {
    var group = tree.sessions[sid];
    var main = group.main;
    var subs = group.subs;

    // Filter: skip entire session if no agents match
    var mainMatches = main && matchesAgentFilter(main);
    var matchingSubs = subs.filter(matchesAgentFilter);
    if (!mainMatches && matchingSubs.length === 0) return;
    var isCollapsed = isSessionCollapsed(sid, !!mainMatches);

    var container = createEl('div', { className: 'agent-group' + (isCollapsed ? ' session-collapsed' : '') });

    // Main agent row (filtered)
    if (main && mainMatches) {
      main._subCount = matchingSubs.length;
      main._sessionCollapsed = isCollapsed;
      container.appendChild(buildAgentRow(main, false, false));
      visibleCount++;
    }

    // Session label — only when there's no main agent for this group
    if (!mainMatches && matchingSubs.length > 0) {
      // Try to get project name from first sub's cwd
      var groupLabel = 'Subagents';
      var firstSub = matchingSubs[0];
      if (firstSub && firstSub.cwd) {
        groupLabel = firstSub.cwd.split('/').filter(Boolean).pop() || groupLabel;
      }
      var subToggle = createEl('div', { className: 'agent-group-label agent-sub-toggle', textContent: (isCollapsed ? '\u25B8 ' : '\u25BE ') + groupLabel + ' \u00B7 ' + matchingSubs.length + ' sub' });
      subToggle.setAttribute('role', 'button');
      subToggle.setAttribute('tabindex', '0');
      subToggle.setAttribute('aria-expanded', String(!isCollapsed));
      subToggle.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); toggleSessionCollapse(sid, !!mainMatches); }
      });
      container.appendChild(subToggle);
    }

    // Toggle click
    (function (capturedSid) {
      container.addEventListener('click', function (e) {
        if (e.target.closest('.agent-sub-toggle')) {
          e.stopPropagation();
          toggleSessionCollapse(capturedSid, !!mainMatches);
        }
      });
    })(sid);

    // Subagents (filtered + collapsible)
    if (matchingSubs.length > 0 && !isCollapsed) {
      var subContainer = createEl('div', { className: 'agent-subs' });
      matchingSubs.forEach(function (sub, j) {
        sub._subCount = 0;
        subContainer.appendChild(buildAgentRow(sub, true, j === matchingSubs.length - 1));
        visibleCount++;
      });
      container.appendChild(subContainer);
    }
    if (isCollapsed) visibleCount += matchingSubs.length; // counted, just folded away

    $agentsList.appendChild(container);
  });

  tree.orphans.forEach(function (agent) {
    if (matchesAgentFilter(agent)) {
      agent._subCount = 0;
      $agentsList.appendChild(buildAgentRow(agent, false, true));
      visibleCount++;
    }
  });

  if (visibleCount === 0) {
    $agentsList.appendChild(createEl('div', {
      className: 'empty-state',
      textContent: agentFilter === 'all' ? 'No agents' : 'No agents in the last 24 h'
    }));
    if (agentFilter !== 'all' && totalCount > activeCount) {
      $agentsList.lastChild.appendChild(createEl('div', { className: 'empty-hint', textContent: 'Choose ALL to see ' + (totalCount - activeCount) + ' older' }));
    }
  }
}

// ── Missions panel ────────────────────────────────────────────────────────

var expandedMissionId = null;

function patchMission(missionId, fields) {
  return fetch('/api/missions/' + missionId, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
    credentials: 'include',
  }).then(function (res) {
    if (!res.ok) return res.json().then(function (b) { showToast('Error: ' + (b.error || res.status)); });
    return res.json().then(function (updated) {
      upsertMission(updated);
      renderMissions();
      updateHeaderStats();
    });
  }).catch(function () { showToast('Failed to update mission'); });
}

function deleteMission(missionId) {
  return fetch('/api/missions/' + encodeURIComponent(missionId), {
    method: 'DELETE',
    credentials: 'include',
  }).then(function (res) {
    if (res.ok || res.status === 404) return;
    return res.json().then(function (body) { throw new Error(body.error || 'Delete failed (' + res.status + ')'); });
  });
}

var clearingMissions = false;
async function removeMissions(missions) {
  if (clearingMissions || !missions.length) return;
  var label = missions.length === 1 ? '“' + missions[0].title + '”' : missions.length + ' missions';
  if (!window.confirm('Delete ' + label + '? This can’t be undone.')) return;
  clearingMissions = true;
  var removed = new Set(), errors = [];
  try {
    for (var mission of missions) {
      try {
        await deleteMission(mission.id);
        removed.add(mission.id);
      } catch (err) {
        errors.push(err.message || 'Could not contact Switchyard.');
      }
    }
    state.missions = state.missions.filter(function (m) { return !removed.has(m.id); });
    if (removed.has(expandedMissionId)) expandedMissionId = null;
    renderMissions();
    updateHeaderStats();
    var result = 'Deleted ' + removed.size + (removed.size === 1 ? ' mission.' : ' missions.');
    if (errors.length) result += ' Kept ' + errors.length + '. ' + errors[0];
    showToast(result);
  } finally {
    clearingMissions = false;
  }
}

function buildMissionActions(mission) {
  var status = mission.status || 'queued';
  var actions = createEl('div', { className: 'mission-actions' });

  // Simple checklist: toggle done / reopen + delete
  if (status === 'completed') {
    var reopenBtn = createEl('button', { className: 'mission-action-btn', textContent: 'Reopen' });
    reopenBtn.addEventListener('click', function () { patchMission(mission.id, { status: 'queued' }); });
    actions.appendChild(reopenBtn);
  } else {
    var doneBtn = createEl('button', { className: 'mission-action-btn success', textContent: 'Mark done' });
    doneBtn.addEventListener('click', function () { patchMission(mission.id, { status: 'completed' }); });
    actions.appendChild(doneBtn);
  }

  var delBtn = createEl('button', { className: 'mission-action-btn danger', textContent: 'Delete' });
  delBtn.addEventListener('click', function () { removeMissions([mission]); });
  actions.appendChild(delBtn);

  return actions;
}

var showCompletedMissions = false;

function renderMissions() {
  var doneCount = state.missions.filter(function (m) { return !isOpenMission(m); }).length;
  $missionsBadge.textContent = state.missions.length - doneCount;
  $missionsBadge.title = doneCount + ' completed';
  var savedFocus = rememberRowFocus($missionsList, 'data-mission-id');
  clearElement($missionsList);
  renderMissionRows(doneCount);
  restoreRowFocus($missionsList, 'data-mission-id', savedFocus);
}

function renderMissionRows(doneCount) {
  if (state.missions.length === 0) {
    $missionsList.appendChild(emptyState('No missions yet', 'A mission is added for each project an agent starts work in.'));
    return;
  }
  if (doneCount === state.missions.length && !showCompletedMissions) {
    $missionsList.appendChild(emptyState('No open missions', 'Every mission is done.'));
  }

  state.missions.forEach(function (mission) {
    var status = mission.status || 'queued';
    var isDone = status === 'completed';
    if (isDone && !showCompletedMissions) return;
    var isExpanded = expandedMissionId === mission.id;
    var isLinked = state.selectedAgentId && mission.assigned_agent_id === state.selectedAgentId;
    var rowClass = 'mission-row' + (isExpanded ? ' expanded' : '') + (isDone ? ' done' : '') + (isLinked ? ' agent-linked' : '');

    // Simple checkbox-style indicator
    var checkbox = createEl('span', {
      className: 'goal-check' + (isDone ? ' checked' : ''),
      textContent: isDone ? '\u2713' : '\u25CB'  // ✓ or ○
    });
    var titleEl = createEl('span', { className: 'mission-title' + (isDone ? ' strikethrough' : ''), textContent: mission.title });

    var metaText = '';
    if (mission.completed_at && isDone) {
      metaText = timeAgo(mission.completed_at);
    } else if (mission.created_at) {
      metaText = timeAgo(mission.created_at);
    }
    var metaEl = metaText ? createEl('span', { className: 'mission-meta', textContent: metaText }) : null;

    var topRow = createEl('div', { className: 'mission-top', tabIndex: 0 }, [checkbox, titleEl, metaEl].filter(Boolean));
    // Keyboard: Enter/Space expands or folds the mission (the click bubbles to the list handler).
    topRow.setAttribute('role', 'button');
    topRow.setAttribute('aria-expanded', String(isExpanded));
    topRow.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.click();
    });
    var children = [topRow];

    // Expanded details
    if (isExpanded) {
      var details = createEl('div', { className: 'mission-expanded' });

      // Description
      if (mission.description) {
        details.appendChild(createEl('div', { className: 'mission-desc', textContent: mission.description }));
      }

      // Agent info
      if (mission.assigned_agent_id) {
        var agent = state.agents.find(function (a) { return a.id === mission.assigned_agent_id || a.agent_id === mission.assigned_agent_id; });
        var agentInfo = createEl('div', { className: 'mission-agent-info' });

        var agentName = agent ? agentDisplayName(agent) : mission.assigned_agent_id;
        var agentStatus = agent ? agent.status : 'unknown';
        var dotChar = STATUS_DOTS[agentStatus] || STATUS_DOTS.disconnected;

        agentInfo.appendChild(createEl('span', { className: 'mission-info-label', textContent: 'Agent:' }));
        agentInfo.appendChild(createEl('span', { className: 'agent-dot ' + agentStatus, textContent: dotChar }));
        agentInfo.appendChild(createEl('span', { className: 'mission-info-value', textContent: agentName, title: mission.assigned_agent_id }));

        if (agent && agent.cwd) {
          agentInfo.appendChild(createEl('br'));
          agentInfo.appendChild(createEl('span', { className: 'mission-info-label', textContent: 'Path:' }));
          agentInfo.appendChild(createEl('span', { className: 'mission-info-value mono', textContent: agent.cwd }));
        }

        if (agent && agent.model) {
          agentInfo.appendChild(createEl('br'));
          agentInfo.appendChild(createEl('span', { className: 'mission-info-label', textContent: 'Model:' }));
          agentInfo.appendChild(createEl('span', { className: 'mission-info-value', textContent: agent.model }));
        }

        if (agent && agent.current_tool) {
          agentInfo.appendChild(createEl('br'));
          agentInfo.appendChild(createEl('span', { className: 'mission-info-label', textContent: 'Doing:' }));
          agentInfo.appendChild(createEl('span', { className: 'mission-info-value', textContent: agent.current_tool }));
        }

        details.appendChild(agentInfo);
      }

      // Timestamps
      var times = createEl('div', { className: 'mission-timestamps' });
      if (mission.started_at) {
        times.appendChild(createEl('span', { textContent: 'Started ' + timeAgo(mission.started_at) }));
      }
      if (mission.completed_at) {
        times.appendChild(createEl('span', { textContent: (isDone ? 'Completed ' : 'Ended ') + timeAgo(mission.completed_at) }));
      }
      if (mission.created_at && !mission.started_at) {
        times.appendChild(createEl('span', { textContent: 'Created ' + timeAgo(mission.created_at) }));
      }
      if (times.childNodes.length > 0) details.appendChild(times);

      // Action buttons
      details.appendChild(buildMissionActions(mission));
      children.push(details);
    }

    var row = createEl('div', { className: rowClass, 'data-mission-id': mission.id }, children);
    $missionsList.appendChild(row);
  });

  if (doneCount > 0) {
    var toggle = createEl('button', {
      className: 'missions-toggle',
      type: 'button',
      textContent: showCompletedMissions ? 'Hide completed' : 'Show ' + doneCount + ' completed',
    });
    toggle.setAttribute('aria-expanded', String(showCompletedMissions));
    toggle.addEventListener('click', function () {
      showCompletedMissions = !showCompletedMissions;
      renderMissions();
    });
    $missionsList.appendChild(toggle);
  }
}

// Click to expand/collapse mission
$missionsList.addEventListener('click', function (e) {
  // Don't toggle if clicking an action button or select
  if (e.target.closest('.mission-action-btn, .mission-agent-select')) return;
  var row = e.target.closest('[data-mission-id]');
  if (!row) return;
  var id = row.getAttribute('data-mission-id');
  expandedMissionId = (expandedMissionId === id) ? null : id;
  renderMissions();
});

// Clear only the missions that appear in the completed group.
var $clearDone = document.getElementById('clear-done-missions');
if ($clearDone) {
  $clearDone.addEventListener('click', function () {
    var done = state.missions.filter(function (m) { return m.status === 'completed'; });
    if (!done.length) return showToast('No completed missions');
    return removeMissions(done);
  });
}

var $clearAll = document.getElementById('clear-all-missions');
if ($clearAll) {
  $clearAll.addEventListener('click', function () {
    if (!state.missions.length) return showToast('No missions');
    return removeMissions(state.missions.slice());
  });
}
