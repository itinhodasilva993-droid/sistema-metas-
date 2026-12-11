(function () {
  'use strict';
  const A = window.App;
  const { api, esc, toast, modal, confirmBox, fmtDate, statusPill, igLink } = A;
  const $ = (s) => document.querySelector(s);

  let users = [];
  let defaultGoal = 140;
  const qState = { page: 1, selected: new Set(), items: [] };
  const hState = { page: 1, status: '' };
  let rankWeeks = 0;

  const loaders = {
    dashboard: loadDashboard,
    avaliacao: loadQueue,
    participantes: loadUsers,
    ranking: loadRanking,
    historico: loadHistory,
    config: loadConfig,
    whatsapp: loadWhatsApp,
    influ: loadInflu,
    grouplog: loadGroupLog,
  };

  document.addEventListener('DOMContentLoaded', async () => {
    const st = await A.initShell();
    if (!st) return;
    const show = A.setupTabs((name) => loaders[name] && loaders[name]());
    document.addEventListener('click', (e) => { const g = e.target.closest('[data-go]'); if (g) show(g.dataset.go); });
    await loadUsersQuiet();
    refreshBadge();
    setInterval(refreshBadge, 30000);
    wireQueue(); wireHistory(); wireRanking(); wireConfig(); wireWhatsApp(); wireInflu(); wireGroupLog();
    $('#btn-new-user').addEventListener('click', newUserModal);
  });

  let lastPending = null, lastPushAt = 0;
  document.addEventListener('metas:push', () => { lastPushAt = Date.now(); refreshBadge(); });
  async function refreshBadge() {
    try {
      const d = await api('/api/admin/submissions?status=pending');
      const b = $('#badge-pending');
      b.textContent = d.total; b.dataset.n = d.total;
      // perfil novo chegou com o painel aberto: toca o alerta (se o push já não tocou)
      if (lastPending !== null && d.total > lastPending && Date.now() - lastPushAt > 40000) {
        if (window.MetasAlert) window.MetasAlert();
        A.toast(`🔔 ${d.total - lastPending === 1 ? 'Perfil pra ser avaliado ⚠' : (d.total - lastPending) + ' perfis pra serem avaliados ⚠'}`, 'ok');
      }
      lastPending = d.total;
    } catch { /* silencioso */ }
  }

  async function loadUsersQuiet() {
    const d = await api('/api/admin/users');
    users = d.users; defaultGoal = d.defaultGoal;
    const opts = '<option value="">Todas as participantes</option>' + users.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('');
    ['#q-user', '#h-user'].forEach((s) => { const el = $(s); const v = el.value; el.innerHTML = opts; el.value = v; });
  }

  // ---------------- DASHBOARD ----------------
  async function loadDashboard() {
    const d = await api('/api/admin/dashboard');
    $('#d-week').textContent = d.week.label;
    const t = d.weekTotals;
    const rate = t.approved + t.rejected ? Math.round((t.approved / (t.approved + t.rejected)) * 100) : 0;
    const last = (d.lastWeekSoFar || {}).approved || 0;
    const diff = t.approved - last;
    const trend = !last && !t.approved ? '' : diff === 0 ? '<span class="trend eq">= igual à semana passada</span>'
      : `<span class="trend ${diff > 0 ? 'up' : 'down'}">${diff > 0 ? '▲' : '▼'} ${Math.abs(diff)} ${diff > 0 ? 'a mais' : 'a menos'} que a semana passada</span>`;
    const teamGoal = d.teamGoal || 0;
    const teamPct = teamGoal ? Math.min(100, Math.round((t.approved / teamGoal) * 100)) : 0;
    const timePct = Math.round((d.weekProgress || 0) * 100);
    $('#d-goal').innerHTML = teamGoal ? `<div class="tg-top"><div><div class="tg-k">Meta da equipe na semana</div>
      <div class="tg-v"><b class="gold-text">${t.approved}</b><span> de ${teamGoal} aprovados</span></div></div>
      <div class="tg-pct gold-text">${teamPct}%</div></div>
      <div class="tg-bar"><i style="width:${teamPct}%"></i><em style="left:${timePct}%" title="Hoje"></em></div>
      <div class="tg-foot"><span>${trend}</span><span class="dim">A marquinha mostra onde a semana está hoje (${timePct}%)</span></div>`
      : '<div class="tg-k">Meta da equipe na semana</div><div class="dim" style="margin-top:6px">Crie participantes para ver a meta da equipe.</div>';
    $('#d-stats').innerHTML = [
      ['Aguardando', d.pendingTotal, 'perfis na fila', '⏳', 'avaliacao'],
      ['Aprovados', t.approved, `de ${t.sent} enviados`, '✔', ''],
      ['Meta batida', `${d.hitCount}/${d.members}`, `meta: ${d.goal} perfis`, '🏆', ''],
      ['Aprovação', rate + '%', `${t.rejected} recusados`, '★', ''],
    ].map(([k, v, s, i, go]) => `<div class="card stat${go ? ' clickable' : ''}"${go ? ` data-go="${go}"` : ''}><div class="ico">${A.ic(i)}</div><div class="k">${k}</div><div class="v gold-text">${v}</div><div class="s">${s}</div></div>`).join('');
    A.renderHighlights($('#d-hl'), d.highlights);
    $('#d-hit').textContent = `${d.hitCount} de ${d.members} bateram`;
    const team = $('#d-team');
    A.renderRanking(null, team, d.ranking, { details: true });
    if (!d.ranking.length) team.innerHTML = `<div class="empty"><div class="e">${A.ic('users')}</div>Crie a primeira participante na aba <a href="#participantes" data-go="participantes">Participantes</a>.</div>`;
    A.bars($('#d-days'), d.days, { total: 'sent', ok: 'approved' });
    $('#d-recent').innerHTML = d.recent.length ? `<div class="table-wrap"><table><tbody>${d.recent.map((r) => `<tr>
      <td class="rc-main">${igLink(r.url, r.handle)}<span class="rc-who">${esc(r.user_name)}</span></td><td class="right rc-st">${statusPill(r.status)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">Nenhum envio ainda.</div>';
  }

  // ---------------- FILA DE AVALIAÇÃO ----------------
  function wireQueue() {
    $('#q-search').addEventListener('input', A.debounce(() => { qState.page = 1; loadQueue(); }));
    $('#q-user').addEventListener('change', () => { qState.page = 1; loadQueue(); });
    $('#q-all').addEventListener('change', (e) => {
      qState.selected = e.target.checked ? new Set(qState.items.map((i) => i.id)) : new Set();
      renderQueue();
    });
    $('#q-bulk-ok').addEventListener('click', () => bulk('approved'));
    $('#q-bulk-no').addEventListener('click', () => bulk('rejected'));
  }

  async function loadQueue() {
    const params = new URLSearchParams({ status: 'pending', page: qState.page, q: $('#q-search').value, user: $('#q-user').value });
    const d = await api('/api/admin/submissions?' + params);
    qState.items = d.items;
    qState.selected = new Set([...qState.selected].filter((id) => d.items.some((i) => i.id === id)));
    renderQueue();
    loadQueueStats();
    A.pager($('#q-pager'), d.page, d.pages, (p) => { qState.page = p; loadQueue(); });
    $('#badge-pending').textContent = d.total; $('#badge-pending').dataset.n = d.total;
    $('#q-count').textContent = d.total ? `${d.total} perfi${d.total === 1 ? 'l esperando' : 's esperando'}. Toque no @ para abrir o Instagram, depois aprove ou recuse.` : 'Nenhum perfil esperando agora.';
  }

  function renderQueue() {
    const list = $('#q-list');
    $('#q-bulk-ok').disabled = $('#q-bulk-no').disabled = qState.selected.size === 0;
    $('#q-all').checked = qState.items.length > 0 && qState.selected.size === qState.items.length;
    if (!qState.items.length) {
      list.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="e">${A.ic('check')}</div>Tudo avaliado! Nenhum perfil aguardando.</div>`;
      return;
    }
    list.innerHTML = qState.items.map((s) => `<div class="q-card ${qState.selected.has(s.id) ? 'selected' : ''}" data-id="${s.id}">
      <div class="q-top"><label class="row" style="margin:0;gap:8px"><input type="checkbox" class="checkbox" data-sel ${qState.selected.has(s.id) ? 'checked' : ''}>
        <span class="q-meta">Enviado por <b>${esc(s.user_name)}</b></span></label><span class="q-meta">${fmtDate(s.created_at)}</span></div>
      <a class="q-open" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" data-open><span class="ig-link"><span class="ig">${A.IG_GLYPH}</span></span>@${esc(s.handle)} <span class="dim">↗</span></a>
      <div class="q-stats" data-stats="${esc(s.handle.toLowerCase())}">${qStatsHtml(s.handle.toLowerCase())}</div>
      <div class="q-actions"><button class="btn btn-ok btn-sm" data-act="approved">✔ Aprovar</button><button class="btn btn-bad btn-sm" data-act="rejected">✕ Recusar</button></div>
    </div>`).join('');
    list.querySelectorAll('.q-card').forEach((card) => {
      const id = Number(card.dataset.id);
      card.querySelector('[data-sel]').addEventListener('change', (e) => {
        e.target.checked ? qState.selected.add(id) : qState.selected.delete(id);
        renderQueue();
      });
      card.querySelector('[data-open]').addEventListener('click', () => card.classList.add('selected-open'));
      card.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => decide(card, id, b.dataset.act)));
    });
  }

  // ---- números do Apify em cada perfil da fila ----
  const qStats = { items: {}, info: null, poll: null };
  function qStatsHtml(h) {
    const st = qStats.items[h], info = qStats.info;
    if (st) {
      if (st.notFound) return '<span class="status repetido">⚠ Perfil não encontrado no Instagram (apagado ou mudou de nome?)</span>';
      if (st.isPrivate) return '<span class="status repetido">🔒 Perfil privado</span>';
      const L = st.last || {};
      return `<div class="q-st-post">${postingChip(st, todayStr())}</div>
        <div class="q-st-nums"><div><b class="gold-text">${fmtN(L.followers)}</b><span>seguidores</span></div>
        <div><b class="${engCls(st.eng)}">${st.eng ? String(st.eng.rate).replace('.', ',') + '%' : '—'}</b><span>engajamento</span></div>
        <div><b>${fmtN(L.posts)}</b><span>posts</span></div></div>
        ${st.eng ? `<div class="q-st-eng">❤ ${fmtN(st.eng.likes)} · 💬 ${fmtN(st.eng.comments)} por post</div>` : ''}`;
    }
    if (!info || !info.enabled) return '';
    if (info.used >= info.limit) return '<span class="dim q-st-wait">Limite de buscas do mês atingido</span>';
    if (info.mode === 'auto') return `<span class="dim q-st-wait">Buscando números... (alguns minutos)</span> <button class="btn btn-ghost btn-sm" data-peek>Ver agora</button>`;
    return '<button class="btn btn-ghost btn-sm" data-peek>📊 Ver números</button>';
  }
  const todayStr = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  async function loadQueueStats() {
    const hs = qState.items.map((s) => s.handle.toLowerCase());
    clearTimeout(qStats.poll);
    if (!hs.length) return;
    try {
      const d = await api('/api/admin/influ/peek?handles=' + encodeURIComponent(hs.join(',')));
      qStats.items = d.items; qStats.info = d;
    } catch { return; }
    document.querySelectorAll('#q-list [data-stats]').forEach((el) => {
      el.innerHTML = qStatsHtml(el.dataset.stats);
      const b = el.querySelector('[data-peek]');
      if (b) b.addEventListener('click', async () => {
        b.disabled = true;
        try { await api('/api/admin/influ/fetch', { method: 'POST', body: { handles: [el.dataset.stats] } }); toast('Buscando números... aparece em 1 ou 2 minutos.', 'ok'); setTimeout(loadQueueStats, 45000); }
        catch (e) { toast(e.message, 'err'); b.disabled = false; }
      });
    });
    // enquanto tiver perfil sem número, confere de novo a cada 40s
    if (hs.some((h) => !qStats.items[h]) && qStats.info.enabled && $('#view-avaliacao').classList.contains('active')) {
      qStats.poll = setTimeout(loadQueueStats, 40000);
    }
  }

  async function decide(card, id, status) {
    let note = '';
    if (status === 'rejected') {
      note = await askNote();
      if (note === null) return;
    }
    try {
      await api('/api/admin/submissions/review', { method: 'POST', body: { ids: [id], status, note } });
      card.classList.add('leaving');
      toast(status === 'approved' ? 'Perfil aprovado ✔' : 'Perfil recusado', status === 'approved' ? 'ok' : '');
      setTimeout(loadQueue, 280);
    } catch (e) { toast(e.message, 'err'); }
  }

  const REASONS = ['Perfil privado', 'Perfil fake', 'Link errado', 'Poucos seguidores', 'Story não postado', 'Sem link no story', 'Perfil repetido'];
  function askNote() {
    return new Promise((resolve) => {
      let value = null;
      modal(`<h2>Recusar perfil</h2>
        <div class="field"><label>Toque no motivo (a participante verá)</label>
        <div class="chips reasons">${REASONS.map((r) => `<button type="button" class="chip chip-btn" data-reason="${r}">${r}</button>`).join('')}</div></div>
        <div class="field"><label>Ou escreva outro motivo</label>
        <input class="input" id="note" maxlength="300" placeholder="Opcional"></div>
        <div class="foot"><button class="btn btn-ghost" data-close>Cancelar</button><button class="btn btn-bad" data-ok>Recusar</button></div>`, {
        onOpen: (m, close) => {
          const go = () => { value = m.querySelector('#note').value; close(); };
          m.querySelector('[data-ok]').addEventListener('click', go);
          m.querySelectorAll('[data-reason]').forEach((b) => b.addEventListener('click', () => { m.querySelector('#note').value = b.dataset.reason; go(); }));
          m.querySelector('#note').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
        },
        onClose: () => resolve(value),
      });
    });
  }

  async function bulk(status) {
    const ids = [...qState.selected];
    if (!ids.length) return;
    let note = '';
    if (status === 'rejected') { note = await askNote(); if (note === null) return; }
    else if (!(await confirmBox(`Aprovar ${ids.length} perfil(is) selecionado(s)?`, 'Aprovar'))) return;
    try {
      const r = await api('/api/admin/submissions/review', { method: 'POST', body: { ids, status, note } });
      toast(`${r.updated} perfil(is) ${status === 'approved' ? 'aprovado(s)' : 'recusado(s)'}`, 'ok');
      qState.selected.clear();
      loadQueue();
    } catch (e) { toast(e.message, 'err'); }
  }

  // ---------------- PARTICIPANTES ----------------
  async function loadUsers() {
    await loadUsersQuiet();
    const tb = $('#u-list');
    if (!users.length) {
      tb.innerHTML = '<tr><td colspan="8"><div class="empty"><div class="e">👥</div>Nenhuma participante ainda. Clique em <b>+ Nova participante</b>.</div></td></tr>';
      return;
    }
    tb.innerHTML = users.map((u) => {
      const goal = u.weekly_goal || defaultGoal;
      const pct = Math.min(100, Math.round((u.week_approved / goal) * 100));
      return `<tr data-id="${u.id}">
        <td><div class="row" style="gap:10px;flex-wrap:nowrap"><div class="avatar" style="width:32px;height:32px;font-size:12px">${esc(A.initials(u.name))}</div><b>${esc(u.name)}</b></div></td>
        <td class="dim">@${esc(u.username)}</td>
        <td style="min-width:140px"><div style="font-size:13px"><b>${u.week_approved}</b> / ${goal}${u.weekly_goal ? ' <span class="dim">(individual)</span>' : ''}</div><div class="pbar ${u.week_approved >= goal ? 'done' : ''}" style="height:6px;margin-top:4px"><i style="width:${pct}%"></i></div></td>
        <td>${u.pending}</td><td>${u.total_approved}</td>
        <td class="dim">${u.last_login_at ? fmtDate(u.last_login_at) : 'nunca'}</td>
        <td>${u.active ? '<span class="status approved">Ativa</span>' : '<span class="status off">Desativada</span>'}</td>
        <td class="actions"><button class="btn btn-ghost btn-sm" data-edit>Gerenciar</button></td></tr>`;
    }).join('');
    tb.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      editUserModal(users.find((u) => u.id === Number(b.closest('tr').dataset.id)));
    }));
  }

  const accessUrl = () => location.origin + '/login';
  const credText = (name, username, password) =>
    `Olá, ${name}! 🏆\nSeu acesso ao painel de metas:\n\nLink: ${accessUrl()}\nUsuário: ${username}\nSenha: ${password}\n\nNo primeiro acesso você vai criar uma nova senha.`;

  function showCreds(title, name, username, password) {
    const text = credText(name, username, password);
    modal(`<h2>${esc(title)}</h2><p class="muted">Copie e envie para ela (WhatsApp, Direct...). A senha não será mostrada de novo.</p>
      <div class="cred">${esc(text)}</div>
      <div class="foot"><button class="btn btn-ghost" data-close>Fechar</button><button class="btn btn-gold" data-copy>Copiar mensagem</button></div>`, {
      onOpen: (m) => m.querySelector('[data-copy]').addEventListener('click', () => A.copy(text)),
    });
  }

  function slug(name) {
    return String(name).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/\s+/g, '.').replace(/[^a-z0-9._-]/g, '').slice(0, 30);
  }

  function newUserModal() {
    modal(`<h2>Nova participante</h2><div class="alert err" data-err></div>
      <form data-f>
        <div class="field"><label>Nome</label><input class="input" name="name" required maxlength="60"></div>
        <div class="field"><label>Usuário de acesso</label><input class="input" name="username" required autocapitalize="none" pattern="[a-zA-Z0-9._\\-]{3,30}"><div class="hint">Gerado a partir do nome, mas você pode mudar.</div></div>
        <div class="field"><label>Senha temporária</label><input class="input" name="password" minlength="6" placeholder="Deixe em branco para gerar automaticamente"></div>
        <div class="field"><label>Meta individual (opcional)</label><input class="input" name="weeklyGoal" type="number" min="1" placeholder="Padrão: ${defaultGoal} por semana"></div>
        <div class="foot"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button class="btn btn-gold">Criar conta</button></div>
      </form>`, {
      onOpen: (m, close) => {
        const f = m.querySelector('[data-f]');
        let touched = false;
        f.elements.username.addEventListener('input', () => { touched = true; });
        f.elements.name.addEventListener('input', () => { if (!touched) f.elements.username.value = slug(f.elements.name.value); });
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          const body = Object.fromEntries(new FormData(f));
          try {
            const r = await api('/api/admin/users', { method: 'POST', body });
            close();
            toast('Conta criada!', 'ok');
            showCreds('Conta criada', body.name, r.username, r.password);
            loadUsers();
          } catch (ex) { const er = m.querySelector('[data-err]'); er.textContent = ex.message; er.classList.add('show'); }
        });
      },
    });
  }

  function editUserModal(u) {
    if (!u) return;
    modal(`<h2>${esc(u.name)}</h2><p class="muted" style="margin-top:-8px">@${esc(u.username)}</p><div class="alert err" data-err></div>
      <form data-f>
        <div class="field"><label>Nome</label><input class="input" name="name" value="${esc(u.name)}" required maxlength="60"></div>
        <div class="field"><label>Meta individual por semana</label><input class="input" name="weeklyGoal" type="number" min="1" value="${u.weekly_goal || ''}" placeholder="Padrão: ${defaultGoal}"><div class="hint">Deixe vazio para usar a meta padrão.</div></div>
        <div class="foot" style="justify-content:space-between">
          <div class="row"><button type="button" class="btn btn-ghost btn-sm" data-reset>Redefinir senha</button>
          <button type="button" class="btn btn-ghost btn-sm" data-toggle>${u.active ? 'Desativar' : 'Reativar'}</button>
          <button type="button" class="btn btn-bad btn-sm" data-del>Excluir</button></div>
          <button class="btn btn-gold">Salvar</button></div>
      </form>`, {
      onOpen: (m, close) => {
        const f = m.querySelector('[data-f]');
        const fail = (ex) => { const er = m.querySelector('[data-err]'); er.textContent = ex.message; er.classList.add('show'); };
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { name: f.elements.name.value, weeklyGoal: f.elements.weeklyGoal.value || null } });
            close(); toast('Salvo!', 'ok'); loadUsers();
          } catch (ex) { fail(ex); }
        });
        m.querySelector('[data-reset]').addEventListener('click', async () => {
          close();
          if (!(await confirmBox(`Gerar uma nova senha temporária para ${u.name}? A senha atual deixará de funcionar.`, 'Gerar senha'))) return;
          try {
            const r = await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { resetPassword: true } });
            showCreds('Nova senha gerada', u.name, r.username, r.password);
          } catch (ex) { toast(ex.message, 'err'); }
        });
        m.querySelector('[data-toggle]').addEventListener('click', async () => {
          try {
            await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { active: !u.active } });
            close(); toast(u.active ? 'Conta desativada' : 'Conta reativada', 'ok'); loadUsers();
          } catch (ex) { fail(ex); }
        });
        m.querySelector('[data-del]').addEventListener('click', async () => {
          close();
          if (!(await confirmBox(`Excluir ${u.name} e TODOS os envios dela? Isso não pode ser desfeito. (Se quiser só bloquear o acesso, use "Desativar".)`, 'Excluir definitivamente', true))) return;
          try { await api(`/api/admin/users/${u.id}`, { method: 'DELETE' }); toast('Conta excluída', 'ok'); loadUsers(); } catch (ex) { toast(ex.message, 'err'); }
        });
      },
    });
  }

  // ---------------- RANKING ----------------
  function wireRanking() {
    $('#r-seg').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      $('#r-seg').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      rankWeeks = Number(b.dataset.w); loadRanking();
    }));
  }
  async function loadRanking() {
    const d = await api('/api/ranking?weeksBack=' + rankWeeks);
    $('#r-week').textContent = d.week;
    A.renderRanking($('#r-podium'), $('#r-list'), d.ranking, { details: true });
  }

  // ---------------- HISTÓRICO ----------------
  function wireHistory() {
    $('#h-seg').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      $('#h-seg').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      hState.status = b.dataset.s; hState.page = 1; loadHistory();
    }));
    $('#h-search').addEventListener('input', A.debounce(() => { hState.page = 1; loadHistory(); }));
    $('#h-user').addEventListener('change', () => { hState.page = 1; loadHistory(); });
  }
  async function loadHistory() {
    const params = new URLSearchParams({ status: hState.status, page: hState.page, q: $('#h-search').value, user: $('#h-user').value });
    const d = await api('/api/admin/submissions?' + params);
    const tb = $('#h-list');
    tb.innerHTML = d.items.length ? d.items.map((s) => `<tr data-id="${s.id}">
      <td>${igLink(s.url, s.handle)}</td><td>${esc(s.user_name)}</td><td class="dim">${fmtDate(s.created_at)}</td>
      <td>${statusPill(s.status)}</td><td class="dim" style="max-width:240px">${esc(s.note || '')}</td>
      <td class="actions">
        ${s.status !== 'approved' ? '<button class="btn btn-ok btn-sm" data-act="approved" title="Aprovar">✔</button>' : ''}
        ${s.status !== 'rejected' ? '<button class="btn btn-bad btn-sm" data-act="rejected" title="Recusar">✕</button>' : ''}
        ${s.status !== 'pending' ? '<button class="btn btn-ghost btn-sm" data-act="pending" title="Voltar para avaliação">↺</button>' : ''}
        <button class="btn btn-ghost btn-sm" data-del title="Apagar envio (libera o perfil para reenvio)">🗑</button>
      </td></tr>`).join('') : '<tr><td colspan="6"><div class="empty">Nenhum envio encontrado.</div></td></tr>';
    tb.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
      const id = Number(b.closest('tr').dataset.id);
      let note = '';
      if (b.dataset.act === 'rejected') { note = await askNote(); if (note === null) return; }
      try { await api('/api/admin/submissions/review', { method: 'POST', body: { ids: [id], status: b.dataset.act, note } }); toast('Atualizado', 'ok'); loadHistory(); refreshBadge(); }
      catch (e) { toast(e.message, 'err'); }
    }));
    tb.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      const id = Number(b.closest('tr').dataset.id);
      if (!(await confirmBox('Apagar este envio? O perfil poderá ser enviado de novo.', 'Apagar', true))) return;
      try { await api('/api/admin/submissions/' + id, { method: 'DELETE' }); toast('Envio apagado', 'ok'); loadHistory(); refreshBadge(); }
      catch (e) { toast(e.message, 'err'); }
    }));
    A.pager($('#h-pager'), d.page, d.pages, (p) => { hState.page = p; loadHistory(); });
  }

  // ---------------- GRUPOS WHATSAPP ----------------
  const waState = { day: '', data: null };
  const WA_ST = { novo: 'Novo', aprovado: 'Aprovado', reprovado: 'Reprovado', abordado: 'Abordado' };
  const fmtTime = (ms) => new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' }).format(ms);
  const ago = (ms) => {
    if (!ms) return 'nunca';
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'agora há pouco';
    if (m < 60) return `há ${m} min`;
    if (m < 1440) return `há ${Math.round(m / 60)} h`;
    return fmtDate(ms);
  };
  function shiftDay(day, n) {
    const [y, m, d] = day.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return t.toISOString().slice(0, 10);
  }
  function wireWhatsApp() {
    $('#wa-day').addEventListener('change', () => { waState.day = $('#wa-day').value; loadWhatsApp(); });
    $('#wa-prev').addEventListener('click', () => { waState.day = shiftDay($('#wa-day').value, -1); loadWhatsApp(); });
    $('#wa-next').addEventListener('click', () => { waState.day = shiftDay($('#wa-day').value, 1); loadWhatsApp(); });
    $('#wa-today').addEventListener('click', () => { waState.day = ''; loadWhatsApp(); });
    ['#wa-f-group', '#wa-f-status'].forEach((s) => $(s).addEventListener('change', loadWaProfiles));
    $('#wa-new-group').addEventListener('click', newWaGroup);
    $('#wa-add-manual').addEventListener('click', () => addWaManual());
  }
  async function loadWhatsApp() {
    let d;
    try { d = await api('/api/admin/whatsapp?day=' + encodeURIComponent(waState.day)); } catch (e) { toast(e.message, 'err'); return; }
    waState.data = d; waState.day = d.day;
    $('#wa-day').value = d.day; $('#wa-day').max = d.today;
    $('#wa-next').disabled = d.day >= d.today;
    renderWaConn(d);
    const st = d.stats;
    const isToday = d.day === d.today;
    $('#wa-stats').innerHTML = [
      ['Perfis novos', st.valid, isToday ? 'hoje, nos grupos ligados' : 'neste dia', '📲'],
      ['Aprovados', st.approved || 0, isToday ? 'hoje, nos grupos ligados' : 'neste dia', '✅'],
      ['Meninas na meta', `${st.girlsHit}/${st.girls}`, 'bateram a meta do dia', '🏆'],
      ['Grupos na meta', `${st.groupsHit}/${st.groups}`, 'todas do grupo bateram', '👥'],
    ].map(([k, v, s, i]) => `<div class="card stat"><div class="ico">${A.ic(i)}</div><div class="k">${k}</div><div class="v gold-text">${v}</div><div class="s">${s}</div></div>`).join('');
    renderWaGroups(d);
    renderWaOthers(d);
    renderWaBoard(d);
    const sel = $('#wa-f-group'); const cur = sel.value;
    sel.innerHTML = '<option value="">Todos os grupos</option>' + d.groups.map((g) => `<option value="${g.id}">${esc(g.name)}${g.active ? '' : ' (desligado)'}</option>`).join('');
    sel.value = d.groups.some((g) => String(g.id) === cur) ? cur : '';
    loadWaProfiles();
  }
  function renderWaConn(d) {
    const w = d.webhook;
    const recent = w.lastHit && Date.now() - w.lastHit < 6 * 3600000;
    const state = !w.lastHit ? '<span class="dot wait"></span>Ainda não chegou nenhuma mensagem'
      : `<span class="dot ${recent ? 'on' : 'wait'}"></span>Última mensagem recebida ${ago(w.lastHit)}`;
    $('#wa-conn').innerHTML = `<div class="wa-conn-top"><div><div class="tg-k">Conexão com o WhatsApp</div><div style="margin-top:6px">${state}</div></div></div>
      <div id="wa-native"></div>
      <details><summary>Z-API (antigo, pago): endereço do webhook</summary>
        <ol>
          <li>Na Z-API, crie uma instância e leia o QR code com o seu WhatsApp (Aparelhos conectados → Conectar aparelho).</li>
          <li>Em <b>Webhooks</b>, cole o endereço abaixo no campo <b>"Ao receber"</b> e salve.</li>
          <li>Só contam os grupos com nome <b>"Prospect da ..."</b>. Eles aparecem aqui <b>ligados</b> sozinhos na primeira mensagem. Os outros grupos (família, amigos) são ignorados.</li>
        </ol>
        <p class="muted" style="margin:12px 0 6px">Endereço do webhook (funciona como senha, não mande pra ninguém):</p>
        <div class="row"><div class="cred grow" id="wa-url">${esc(w.url)}</div>
          <button class="btn btn-gold btn-sm" id="wa-copy">Copiar</button>
          ${w.fromEnv ? '' : '<button class="btn btn-ghost btn-sm" id="wa-rotate" title="Gera um endereço novo; o antigo para de funcionar">Trocar senha</button>'}</div>
      </details>
      ${[['Última mensagem de GRUPO que chegou (para conferir)', w.lastGroup], ['Última mensagem que chegou (qualquer conversa)', w.last]].filter((x) => x[1]).map(([t, l]) => `<details><summary>${t}</summary>
        <p class="muted" style="margin:10px 0 6px">${fmtDate(l.at)} · Resultado: <b>${esc(l.result && (l.result.ignored ? 'ignorada (' + l.result.ignored + ')' : `${l.result.saved || 0} perfil(is) salvo(s)`))}</b></p>
        <div class="cred" style="max-height:260px;overflow:auto;font-size:12px">${esc(l.raw)}</div></details>`).join('')}`;
    $('#wa-copy').addEventListener('click', () => A.copy(w.url));
    loadWaNative();
    const rot = $('#wa-rotate');
    if (rot) rot.addEventListener('click', async () => {
      if (!(await confirmBox('Gerar um endereço novo? O antigo para de funcionar e você vai precisar colar o novo na Z-API.', 'Gerar novo', true))) return;
      try { await api('/api/admin/whatsapp/token', { method: 'POST' }); toast('Endereço novo gerado. Cole na Z-API.', 'ok'); loadWhatsApp(); } catch (e) { toast(e.message, 'err'); }
    });
  }
  // ---- Bot próprio (grátis): QR code ----
  let waNativeTimer = null;
  async function loadWaNative() {
    clearTimeout(waNativeTimer);
    const box = $('#wa-native'); if (!box) return;
    let n; try { n = await api('/api/admin/whatsapp/native'); } catch { return; }
    renderWaNative(n);
    if (['qr', 'qr_wait', 'connecting', 'reconnecting'].includes(n.status) && $('#view-whatsapp').classList.contains('active')) waNativeTimer = setTimeout(loadWaNative, 3000);
  }
  function renderWaNative(n) {
    const box = $('#wa-native'); if (!box) return;
    const txt = {
      open: `<span class="dot on"></span>Bot conectado${n.me ? ` no número <b>${esc(n.me.id)}</b>` : ''}. Os grupos "Prospect da ..." entram sozinhos.`,
      qr: '<span class="dot wait"></span>Leia o QR code com o WhatsApp do número que está nos grupos',
      qr_wait: '<span class="dot wait"></span>Gerando o QR code...',
      connecting: '<span class="dot wait"></span>Conectando...',
      reconnecting: '<span class="dot wait"></span>Reconectando...',
      logged_out: '<span class="dot"></span>Desconectado no celular. Clique em Conectar WhatsApp.',
      error: '<span class="dot"></span>Não conectou. Clique em Conectar WhatsApp de novo.',
      off: '<span class="dot"></span>Bot desligado. Clique em Conectar WhatsApp.',
    }[n.status] || n.status;
    box.innerHTML = `<div class="wa-native" style="margin-top:14px;padding-top:14px;border-top:1px solid var(--line, rgba(255,255,255,.08))">
        <div class="tg-k">Bot próprio (grátis, sem Z-API)</div>
        <div style="margin-top:6px">${txt}</div>
        ${n.error && n.status !== 'open' ? `<p class="muted" style="margin:6px 0 0">${esc(n.error)}</p>` : ''}
        ${n.qr ? `<div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center;margin-top:12px">
            <img src="${n.qr}" alt="QR code" width="240" height="240" style="background:#fff;border-radius:12px;padding:8px">
            <ol style="margin:0;padding-left:18px;line-height:1.7">
              <li>No celular, abra o <b>WhatsApp</b> do número que está nos grupos.</li>
              <li>Toque em <b>⋮</b> ou <b>Configurações</b> → <b>Aparelhos conectados</b>.</li>
              <li>Toque em <b>Conectar aparelho</b> e aponte a câmera para este QR.</li>
            </ol></div>` : ''}
        <div class="row" style="margin-top:12px">${n.status === 'open'
          ? '<button class="btn btn-ghost btn-sm" id="wa-n-out">Desconectar</button>'
          : ['qr', 'qr_wait', 'connecting', 'reconnecting'].includes(n.status) ? '' : '<button class="btn btn-gold btn-sm" id="wa-n-start">Conectar WhatsApp</button>'}</div>
      </div>`;
    const st = $('#wa-n-start');
    if (st) st.addEventListener('click', async () => {
      st.disabled = true; st.textContent = 'Gerando QR...';
      try { renderWaNative(await api('/api/admin/whatsapp/native/start', { method: 'POST' })); } catch (e) { toast(e.message, 'err'); }
      setTimeout(loadWaNative, 1500);
    });
    const out = $('#wa-n-out');
    if (out) out.addEventListener('click', async () => {
      if (!(await confirmBox('Desconectar o bot do WhatsApp? Os perfis param de entrar até ler o QR de novo.', 'Desconectar', true))) return;
      try { renderWaNative(await api('/api/admin/whatsapp/native/logout', { method: 'POST' })); } catch (e) { toast(e.message, 'err'); }
    });
  }
  function renderWaGroups(d) {
    const box = $('#wa-groups');
    if (!d.groups.length) { box.innerHTML = '<div class="empty"><div class="e">💬</div>Nenhum grupo ainda. Assim que alguém mandar um @ num grupo "Prospect da ...", ele aparece aqui.</div>'; return; }
    box.innerHTML = d.groups.map((g) => {
      const pct = g.target ? Math.min(100, Math.round((g.valid / g.target) * 100)) : 0;
      return `<div class="wa-group ${g.active ? '' : 'off'}" data-id="${g.id}">
        <div class="wa-g-top"><div style="min-width:0"><div class="wa-g-name">${esc(g.name)}</div>
          <div class="wa-g-sub">${g.active ? `${g.valid}/${g.target} hoje · meta ${g.daily_goal} por menina · ${g.peopleHit}/${g.people} bateram` : 'Desligado: não conta nada'}</div>
          ${g.wa_name && g.wa_name !== g.name ? `<div class="wa-g-sub">No WhatsApp: <b>${esc(g.wa_name)}</b></div>` : ''}
          ${g.manual ? '<div class="wa-g-sub">Criado à mão · liga sozinho no 1º recado do grupo no WhatsApp</div>' : ''}</div>
          <div class="wa-g-btns">${g.active ? '' : '<button class="btn btn-gold btn-sm" data-on>Ligar</button>'}<button class="btn btn-ghost btn-sm" data-edit>Editar</button></div></div>
        ${g.active ? `<div class="pbar ${g.hit ? 'green' : ''}"><i style="width:${pct}%"></i></div>` : ''}</div>`;
    }).join('');
    box.querySelectorAll('.wa-group').forEach((el) => {
      const g = d.groups.find((x) => x.id === Number(el.dataset.id));
      const on = el.querySelector('[data-on]');
      if (on) on.addEventListener('click', async () => {
        try { await api('/api/admin/whatsapp/groups/' + g.id, { method: 'PATCH', body: { active: true } }); toast('Grupo ligado ✔ A partir de agora os perfis contam.', 'ok'); loadWhatsApp(); } catch (e) { toast(e.message, 'err'); }
      });
      el.querySelector('[data-edit]').addEventListener('click', () => editWaGroup(g));
    });
  }
  function renderWaOthers(d) {
    const box = $('#wa-others');
    const list = d.otherGroups || [];
    if (!list.length) { box.innerHTML = ''; return; }
    box.innerHTML = `<details class="mt"><summary>Outros grupos que mandaram mensagem (${list.length}) · não contam</summary>
      <p class="muted" style="margin:8px 0">Só o nome fica guardado, nada da conversa. Se algum for das meninas com nome diferente, toque em Ligar.</p>
      ${list.map((o) => `<div class="wa-group off" data-chat="${esc(o.chat_id)}"><div class="wa-g-top"><div style="min-width:0">
        <div class="wa-g-name">${esc(o.name || 'Sem nome')}</div><div class="wa-g-sub">${ago(o.at)} · ${o.count || 1} mensagem(ns)</div></div>
        <div class="wa-g-btns"><button class="btn btn-gold btn-sm" data-adopt>Ligar</button></div></div></div>`).join('')}</details>`;
    box.querySelectorAll('[data-adopt]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/api/admin/whatsapp/groups/adopt', { method: 'POST', body: { chat_id: b.closest('[data-chat]').dataset.chat } }); toast('Grupo ligado ✔', 'ok'); loadWhatsApp(); } catch (e) { toast(e.message, 'err'); }
    }));
  }
  function newWaGroup() {
    modal(`<h2>Novo grupo</h2><p class="muted" style="margin-top:-6px">Use se um grupo "Prospect da ..." ainda não apareceu. Quando chegar o 1º recado desse grupo no WhatsApp com o mesmo nome, ele passa a contar sozinho.</p><div class="alert err" data-err></div>
      <form data-f><div class="field"><label>Nome do grupo (igual ao do WhatsApp)</label><input class="input" name="name" placeholder="Prospect da Ana" required maxlength="80"></div>
        <div class="foot"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button class="btn btn-gold">Criar</button></div></form>`, {
      onOpen: (m, close) => {
        const f = m.querySelector('[data-f]');
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try { const r = await api('/api/admin/whatsapp/groups', { method: 'POST', body: { name: f.elements.name.value } }); close(); toast(r.existed ? 'Esse grupo já existe.' : 'Grupo criado ✔', 'ok'); await loadWhatsApp(); }
          catch (ex) { const er = m.querySelector('[data-err]'); er.textContent = ex.message; er.classList.add('show'); }
        });
      },
    });
  }
  function addWaManual() {
    const d = waState.data || { groups: [] };
    if (!d.groups.length) { toast('Crie o grupo primeiro (+ Grupo).', 'err'); return; }
    const cur = $('#wa-f-group').value;
    modal(`<h2>Lançar perfis à mão</h2><p class="muted" style="margin-top:-6px">Para os links que mandaram no grupo e não entraram. Entram no dia que está aberto (${esc(waState.day)}).</p><div class="alert err" data-err></div>
      <form data-f>
        <div class="field"><label>Grupo</label><select class="input" name="group_id">${d.groups.map((g) => `<option value="${g.id}" ${String(g.id) === cur ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Quem mandou</label><input class="input" name="sender_name" placeholder="Ex.: Lariih" maxlength="80" required></div>
        <div class="field"><label>Links ou @ (um por linha)</label><textarea class="input" name="text" rows="5" placeholder="@thaiane__carvalho20&#10;https://instagram.com/grazielly_santos_19" required></textarea></div>
        <div class="foot"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button class="btn btn-gold">Lançar</button></div></form>`, {
      onOpen: (m, close) => {
        const f = m.querySelector('[data-f]');
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            const r = await api('/api/admin/whatsapp/profiles', { method: 'POST', body: { group_id: f.elements.group_id.value, sender_name: f.elements.sender_name.value, text: f.elements.text.value, day: waState.day } });
            close(); toast(`${r.saved} perfil(is) lançado(s) ✔${r.skipped.length ? ` · ${r.skipped.length} já estava(m) lá` : ''}`, 'ok'); loadWhatsApp();
          } catch (ex) { const er = m.querySelector('[data-err]'); er.textContent = ex.message; er.classList.add('show'); }
        });
      },
    });
  }
  function editWaGroup(g) {
    modal(`<h2>Editar grupo</h2><div class="alert err" data-err></div>
      <form data-f>
        <div class="field"><label>Nome do grupo</label><input class="input" name="name" value="${esc(g.name)}" required maxlength="80"></div>
        <div class="field"><label>Meta por dia (perfis por menina)</label><input class="input" name="daily_goal" type="number" min="1" max="500" value="${g.daily_goal}" required></div>
        <div class="field"><label>Bot neste grupo</label><select class="input" name="active"><option value="1" ${g.active ? 'selected' : ''}>Ligado (conta os perfis)</option><option value="0" ${g.active ? '' : 'selected'}>Desligado (ignora o grupo)</option></select></div>
        <div class="foot" style="justify-content:space-between"><button type="button" class="btn btn-bad btn-sm" data-del>Apagar grupo</button>
          <div class="row"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button class="btn btn-gold">Salvar</button></div></div>
      </form>`, {
      onOpen: (m, close) => {
        const f = m.querySelector('[data-f]');
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            await api('/api/admin/whatsapp/groups/' + g.id, { method: 'PATCH', body: { name: f.elements.name.value, daily_goal: f.elements.daily_goal.value, active: f.elements.active.value === '1' } });
            close(); toast('Grupo salvo!', 'ok'); loadWhatsApp();
          } catch (ex) { const er = m.querySelector('[data-err]'); er.textContent = ex.message; er.classList.add('show'); }
        });
        m.querySelector('[data-del]').addEventListener('click', async () => {
          close();
          if (!(await confirmBox(`Apagar o grupo "${g.name}" e todos os perfis dele? Se chegar mensagem nova, ele volta desligado.`, 'Apagar', true))) return;
          try { await api('/api/admin/whatsapp/groups/' + g.id, { method: 'DELETE' }); toast('Grupo apagado', 'ok'); loadWhatsApp(); } catch (ex) { toast(ex.message, 'err'); }
        });
      },
    });
  }
  function renderWaBoard(d) {
    const box = $('#wa-board');
    const list = d.board.filter((b) => b.group_active);
    $('#wa-board-note').textContent = list.length ? `${list.filter((b) => b.hit).length} de ${list.length} bateram` : '';
    if (!list.length) { box.innerHTML = '<div class="empty"><div class="e">🏁</div>Ninguém mandou perfil nos grupos ligados neste dia.</div>'; return; }
    box.innerHTML = list.map((b) => `<div class="wa-person"><div style="min-width:0"><div class="nm">${esc(b.sender_name || b.sender_phone || 'Sem nome')}</div>
      <div class="gp">${esc(b.group_name)}${b.sender_phone ? ' · ' + esc(b.sender_phone) : ''}</div></div>
      <div class="rt"><span class="num gold-text">${b.valid}</span><span class="dim">/${b.goal}</span><br>
        ${b.hit ? '<span class="status bateu">Bateu</span>' : `<span class="status faltam">Faltam ${b.goal - b.valid}</span>`}</div></div>`).join('');
  }
  async function loadWaProfiles() {
    const params = new URLSearchParams({ day: waState.day, group: $('#wa-f-group').value, status: $('#wa-f-status').value });
    let d;
    try { d = await api('/api/admin/whatsapp/profiles?' + params); } catch (e) { toast(e.message, 'err'); return; }
    $('#wa-p-count').textContent = d.items.length ? `${d.items.length} neste dia` : '';
    const tb = $('#wa-list');
    tb.innerHTML = d.items.length ? d.items.map((p) => `<tr data-id="${p.id}" class="${p.repeated ? 'rep' : ''}">
      <td>${igLink(p.url, p.handle)}${p.repeated ? `<span class="rep-note"><span class="status repetido">Repetido</span> ${esc(p.repeat_note || '')}</span>` : ''}</td>
      <td class="dim">${esc(p.group_name)}</td>
      <td>${esc(p.sender_name || '')}${p.sender_phone ? `<span class="rep-note">${esc(p.sender_phone)}</span>` : ''}</td>
      <td class="dim c-time">${fmtTime(p.created_at)}</td>
      <td class="c-st"><select class="input" data-st>${Object.entries(WA_ST).map(([k, v]) => `<option value="${k}" ${p.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        ${p.reviewer ? `<span class="rep-note">por ${esc(p.reviewer)}</span>` : ''}</td></tr>`).join('')
      : '<tr><td colspan="5"><div class="empty">Nenhum perfil neste dia.</div></td></tr>';
    tb.querySelectorAll('[data-st]').forEach((s) => s.addEventListener('change', async () => {
      const id = Number(s.closest('tr').dataset.id);
      try { await api(`/api/admin/whatsapp/profiles/${id}/status`, { method: 'POST', body: { status: s.value } }); toast('Status salvo ✔', 'ok'); }
      catch (e) { toast(e.message, 'err'); loadWaProfiles(); }
    }));
  }

  // ---------------- MARGEM DAS INFLU ----------------
  const INF_M = [
    { k: 'followers', t: 'Seguidores', i: '👥' },
    { k: 'following', t: 'Seguindo', i: '➕' },
    { k: 'posts', t: 'Publicações', i: '🖼' },
    { k: 'story_views', t: 'Viram os stories', i: '👁', opt: true },
    { k: 'profile_views', t: 'Visitas ao perfil', i: '🔎', opt: true },
  ];
  const infState = { data: null, page: 1 };
  const nf = new Intl.NumberFormat('pt-BR');
  const nfc = new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });
  const fmtN = (v) => (v == null ? '—' : v >= 100000 ? nfc.format(v) : nf.format(v));
  const fmtDay = (d) => { const [y, m, dd] = d.split('-'); return `${dd}/${m}${y !== String(new Date().getFullYear()) ? '/' + y.slice(2) : ''}`; };
  const shiftDayJs = (day, n) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
  function deltaPill(v, base, unit = '') {
    if (v == null) return '';
    const pct = base ? ` (${v >= 0 ? '+' : ''}${(Math.round((v / base) * 1000) / 10).toString().replace('.', ',')}%)` : '';
    if (v === 0) return `<span class="inf-d eq">= igual${unit}</span>`;
    return `<span class="inf-d ${v > 0 ? 'up' : 'down'}">${v > 0 ? '▲ +' : '▼ '}${nf.format(v)}${unit}${pct}</span>`;
  }
  function postingChip(p, today) {
    if (!p.lastPost) return '<span class="status repetido">Sem dado de post</span>';
    const d = daysBetween(p.lastPost, today);
    const when = d === 0 ? 'hoje' : d === 1 ? 'ontem' : `há ${d} dias`;
    const cls = p.posting === 'active' ? 'aprovado' : p.posting === 'slow' ? 'novo' : 'reprovado';
    const txt = p.posting === 'active' ? 'Postando' : p.posting === 'slow' ? 'Devagar' : 'Parado';
    return `<span class="status ${cls}">${txt}</span> <span class="dim inf-when-s">último post ${when}</span>`;
  }
  function lineChart(series, key, { w = 320, h = 70, axes = false } = {}) {
    const pts = series.filter((p) => p[key] != null);
    if (pts.length < 2) return `<div class="inf-nochart">${pts.length ? 'Gráfico depois da 2ª busca' : 'Busca na próxima troca (4h)'}</div>`;
    const padL = axes ? 46 : 4, padR = 6, padT = 8, padB = axes ? 22 : 6;
    const vs = pts.map((p) => p[key]);
    let lo = Math.min(...vs), hi = Math.max(...vs);
    if (lo === hi) { lo -= 1; hi += 1; }
    const t0 = Date.parse(pts[0].day), t1 = Date.parse(pts[pts.length - 1].day);
    const X = (d) => padL + ((Date.parse(d) - t0) / (t1 - t0 || 1)) * (w - padL - padR);
    const Y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (h - padT - padB);
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.day).toFixed(1)},${Y(p[key]).toFixed(1)}`).join('');
    const area = `${line}L${X(pts[pts.length - 1].day).toFixed(1)},${h - padB}L${X(pts[0].day).toFixed(1)},${h - padB}Z`;
    const gid = 'g' + Math.random().toString(36).slice(2, 8);
    let ax = '';
    if (axes) {
      ax = [hi, (hi + lo) / 2, lo].map((v) => `<line x1="${padL}" x2="${w - padR}" y1="${Y(v)}" y2="${Y(v)}" class="gl"/><text x="${padL - 6}" y="${Y(v) + 4}" text-anchor="end">${fmtN(Math.round(v))}</text>`).join('');
      const step = Math.max(1, Math.ceil(pts.length / 6));
      ax += pts.filter((_, i) => i % step === 0 || i === pts.length - 1).map((p) => `<text x="${X(p.day)}" y="${h - 6}" text-anchor="middle">${fmtDay(p.day)}</text>`).join('');
    }
    const dots = axes ? pts.map((p) => `<circle cx="${X(p.day)}" cy="${Y(p[key])}" r="3"><title>${fmtDay(p.day)}: ${nf.format(p[key])}</title></circle>`).join('')
      : `<circle cx="${X(pts[pts.length - 1].day)}" cy="${Y(pts[pts.length - 1][key])}" r="3"/>`;
    return `<svg class="inf-chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Evolução">
      <defs><linearGradient id="${gid}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#d4af37" stop-opacity=".35"/><stop offset="1" stop-color="#d4af37" stop-opacity="0"/></linearGradient></defs>
      ${ax}<path d="${area}" fill="url(#${gid})"/><path d="${line}" class="ln"/>${dots}</svg>`;
  }
  function wireInflu() {
    $('#inf-new').addEventListener('click', addProfileModal);
    const reload = () => { infState.page = 1; loadInflu(); };
    $('#inf-q').addEventListener('input', A.debounce ? A.debounce(reload, 300) : reload);
    ['#inf-who', '#inf-filter', '#inf-sort'].forEach((s) => $(s).addEventListener('change', reload));
  }
  async function loadInflu() {
    const params = new URLSearchParams({ q: $('#inf-q').value, who: $('#inf-who').value, filter: $('#inf-filter').value, sort: $('#inf-sort').value, page: infState.page });
    let d;
    try { d = await api('/api/admin/influ?' + params); } catch (e) { toast(e.message, 'err'); return; }
    infState.data = d;
    const t = d.totals;
    $('#inf-stats').innerHTML = [
      ['Na aba agora', nf.format(t.profiles), 'troca a cada 2 dias, às 4h', '✅'],
      ['Com números', `${nf.format(t.withData)}`, t.followers ? `${fmtN(t.followers)} seguidores somados` : 'lance os números de cada perfil', '📊'],
      ['Engajamento', t.engAvg != null ? String(t.engAvg).replace('.', ',') + '%' : '—', t.engCount ? `curtidas + comentários ÷ seguidores (${t.engCount} perfis)` : 'aparece depois da próxima busca', '💬'],
      ['Postando', nf.format(t.active), 'postaram nos últimos 7 dias', '🔥'],
      ['Parados', nf.format(t.stopped), 'sem post há mais de 14 dias', '💤'],
    ].map(([k, v, s, i]) => `<div class="card stat"><div class="ico">${A.ic(i)}</div><div class="k">${k}</div><div class="v gold-text">${v}</div><div class="s">${s}</div></div>`).join('');
    renderInfAuto(d.auto);
    const sel = $('#inf-who'); const cur = sel.value;
    sel.innerHTML = '<option value="">Todas as meninas</option>' + d.people.map((n) => `<option ${n === cur ? 'selected' : ''}>${esc(n)}</option>`).join('');
    const box = $('#inf-list');
    if (!d.items.length) {
      box.innerHTML = `<div class="empty"><div class="e">📈</div>${t.profiles ? 'Nenhum perfil com esse filtro.' : 'Nenhum perfil aprovado nos últimos 2 dias. Assim que você aprovar perfis na Avaliação (ou em Prospects), eles aparecem aqui.'}</div>`;
    } else {
      box.innerHTML = d.items.map((p, idx) => {
        const L = p.last || {}, P = p.prev || {};
        const src = p.source === 'whatsapp' ? `WhatsApp · ${esc(p.group || '')}` : p.source === 'manual' ? 'Adicionado à mão' : 'Site';
        return `<div class="inf-row" data-i="${idx}">
          <div class="inf-r-main"><div class="inf-r-h">${igLink(p.url, p.handle)}</div>
            <div class="inf-r-sub">${esc(p.who || '—')} · ${src} · ${p.waiting && !p.last ? `<span class="inf-wait">busca ${fmtDate(p.fetchAt)}</span> · ` : ''}<span class="inf-leave">sai ${fmtDate(p.expiresAt)}</span></div>
            <div class="inf-r-post">${p.isPrivate ? '<span class="status repetido">🔒 Privado · não é buscado de novo</span>' : postingChip(p, d.today)}</div></div>
          <div class="inf-r-nums">
            <div class="inf-r-n"><span class="v gold-text">${fmtN(L.followers)}</span><span class="k">seguidores</span>${deltaPill(p.delta.followers, P.followers)}</div>
            <div class="inf-r-n"><span class="v ${engCls(p.eng)}">${p.eng ? String(p.eng.rate).replace('.', ',') + '%' : '—'}</span><span class="k">engajamento</span>${p.eng ? `<span class="inf-eng-s">❤ ${fmtN(p.eng.likes)} · 💬 ${fmtN(p.eng.comments)} por post</span>` : ''}</div>
            <div class="inf-r-n"><span class="v">${fmtN(L.posts)}</span><span class="k">posts</span>${p.delta.posts ? `<span class="inf-d ${p.delta.posts > 0 ? 'up' : 'down'}">${p.delta.posts > 0 ? '+' : ''}${p.delta.posts} desde a 1ª busca</span>` : ''}</div>
          </div>
          <div class="inf-r-spark">${lineChart(p.series, 'followers', { w: 160, h: 46 })}</div>
          <div class="inf-r-btns"><button class="btn btn-gold btn-sm" data-add>+ Números</button><button class="btn btn-ghost btn-sm" data-hist>Evolução</button></div>
        </div>`;
      }).join('');
      box.querySelectorAll('.inf-row').forEach((el) => {
        const p = d.items[Number(el.dataset.i)];
        el.querySelector('[data-add]').addEventListener('click', () => statsModal(p));
        el.querySelector('[data-hist]').addEventListener('click', () => histModal(p));
      });
    }
    A.pager($('#inf-pager'), d.page, d.pages, (pg) => { infState.page = pg; loadInflu(); });
  }
  // taxa de engajamento: abaixo de 1% fraco, 1–3% bom, acima de 3% ótimo
  const engCls = (e) => (!e ? '' : e.rate >= 3 ? 'eng-hi' : e.rate >= 1 ? 'eng-mid' : 'eng-lo');
  function leaveIn(ms) {
    const h = Math.max(0, Math.round((ms - Date.now()) / 3600000));
    return h < 1 ? 'em menos de 1h' : h === 1 ? 'em 1h' : `em ${h}h`;
  }
  let infPoll = null;
  function renderInfAuto(a) {
    const box = $('#inf-auto');
    if (!a) { box.style.display = 'none'; return; }
    const L = a.last;
    let st;
    if (!a.enabled) st = '<span class="dot wait"></span>Desligada. Para os números virem sozinhos, crie a conta no Apify e coloque o <b>APIFY_TOKEN</b> no Render.';
    else if (a.running) st = '<span class="dot wait"></span>Buscando agora... pode levar alguns minutos.';
    else if (L && !L.ok) st = `<span class="dot bad"></span>A última busca falhou (${fmtDate(L.at)}): ${esc(L.error)}`;
    else st = `<span class="dot on"></span>Ligada. A cada 2 dias, às 4h, a turma antiga sai e os perfis novos são buscados. Próxima troca: <b>${fmtDate(a.nextCycle)}</b>.${L ? ` Última busca ${fmtDate(L.at)} (${L.updated} de ${L.asked}${L.skippedPrivate ? `, ${L.skippedPrivate} privados pulados` : ''}${L.notFound ? `, ${L.notFound} não encontrados` : ''}).` : ''} Só perfis aprovados são buscados, e quem é privado não é buscado de novo.`;
    const pct = a.limit ? Math.min(100, Math.round((a.used / a.limit) * 100)) : 0;
    box.innerHTML = `<div class="inf-auto-row"><div style="flex:1 1 320px"><div class="tg-k">Atualização automática (Apify)</div><div class="inf-auto-st">${st}</div>
      ${a.enabled ? `<div class="inf-auto-use"><div class="pbar ${pct >= 90 ? '' : 'green'}"><i style="width:${pct}%"></i></div>
        <span>Este mês: <b>${nf.format(a.used || 0)}</b> de <b>${nf.format(a.limit)}</b> buscas (limite pra ficar no grátis, ~US$ ${((a.limit || 0) * 0.0026).toFixed(2).replace('.', ',')}) · <a href="#" id="inf-limit">mudar</a></span>
        <label class="inf-qmode">Fila de Avaliação: <select class="input" id="inf-qmode"><option value="auto" ${a.queueMode !== 'manual' ? 'selected' : ''}>buscar sozinho quando o perfil chega</option><option value="manual" ${a.queueMode === 'manual' ? 'selected' : ''}>só quando eu clicar em "Ver números"</option></select></label></div>` : ''}</div>
      ${a.enabled ? `<button class="btn btn-gold btn-sm" id="inf-refresh" ${a.running ? 'disabled' : ''}>Atualizar agora</button>` : ''}</div>`;
    const qm = $('#inf-qmode');
    if (qm) qm.addEventListener('change', async () => {
      try { await api('/api/admin/influ/queue-mode', { method: 'PUT', body: { mode: qm.value } }); toast('Salvo ✔', 'ok'); } catch (e) { toast(e.message, 'err'); }
    });
    const lim = $('#inf-limit');
    if (lim) lim.addEventListener('click', (e) => {
      e.preventDefault();
      modal(`<h2>Limite de buscas por mês</h2><p class="muted" style="margin-top:-6px">Quando chegar nesse número, o site para de buscar até o dia 1º. A conta grátis do Apify dá uns 1.900 perfis por mês (US$ 5).</p><div class="alert err" data-err></div>
        <form data-f><div class="field"><label>Perfis por mês</label><input class="input" name="limit" type="number" min="0" max="100000" value="${a.limit}" required></div>
        <div class="foot"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button class="btn btn-gold">Salvar</button></div></form>`, {
        onOpen: (m, close) => m.querySelector('[data-f]').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          try { await api('/api/admin/influ/limit', { method: 'PUT', body: { limit: ev.target.elements.limit.value } }); close(); toast('Limite salvo ✔', 'ok'); loadInflu(); }
          catch (ex) { const er = m.querySelector('[data-err]'); er.textContent = ex.message; er.classList.add('show'); }
        }),
      });
    });
    const b = $('#inf-refresh');
    if (b) b.addEventListener('click', async () => {
      if (!(await confirmBox('Buscar de novo os perfis que estão na aba? Os privados são pulados. Cada perfil conta 1 busca no limite do mês.', 'Atualizar'))) return;
      try { await api('/api/admin/influ/refresh', { method: 'POST' }); toast('Atualizando... os números aparecem em alguns minutos.', 'ok'); loadInflu(); } catch (e) { toast(e.message, 'err'); }
    });
    clearTimeout(infPoll);
    if (a.running) infPoll = setTimeout(() => { if ($('#view-influ').classList.contains('active')) loadInflu(); }, 20000);
  }
  function addProfileModal() {
    modal(`<h2>Adicionar perfil</h2><p class="muted" style="margin-top:-6px">Os perfis aprovados já entram sozinhos. Use isto só para um perfil de fora (ex.: uma influ da agência).</p><div class="alert err" data-err></div>
      <form data-f>
        <div class="field"><label>@ ou link do Instagram</label><input class="input" name="handle" required placeholder="@perfil" autocapitalize="off" autocorrect="off"></div>
        <div class="field"><label>Nome (opcional)</label><input class="input" name="name" maxlength="60"></div>
        <div class="foot"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button class="btn btn-gold">Adicionar</button></div>
      </form>`, {
      onOpen: (m, close) => {
        const f = m.querySelector('[data-f]');
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try { await api('/api/admin/influ', { method: 'POST', body: { handle: f.elements.handle.value, name: f.elements.name.value } }); close(); toast('Perfil adicionado ✔', 'ok'); loadInflu(); }
          catch (ex) { const er = m.querySelector('[data-err]'); er.textContent = ex.message; er.classList.add('show'); }
        });
      },
    });
  }
  function statsModal(p, day) {
    const today = infState.data.today;
    const pick = (d) => p.series.find((s) => s.day === d);
    const ex = pick(day || today);
    const L = p.last || {};
    const field = (m) => `<div class="field"><label>${m.i} ${m.t}</label><input class="input" name="${m.k}" inputmode="decimal" placeholder="${L[m.k] != null ? 'último: ' + nf.format(L[m.k]) : 'Ex.: 12500'}" value="${ex && ex[m.k] != null ? ex[m.k] : ''}"></div>`;
    modal(`<h2>Lançar números</h2><p class="muted" style="margin-top:-6px">@${esc(p.handle)} · ${esc(p.who || '')}</p><div class="alert err" data-err></div>
      <form data-f>
        <div class="field"><label>Dia</label><input class="input" type="date" name="day" value="${day || today}" max="${today}" required></div>
        <div class="alert ok" data-ex style="${ex ? '' : 'display:none'}">Esse dia já tem números. Salvar vai substituir.</div>
        <div class="grid g-2 inf-form">${INF_M.filter((m) => !m.opt).map(field).join('')}
          <div class="field"><label>📅 Data do último post</label><input class="input" type="date" name="last_post" max="${today}" value="${ex && ex.last_post ? ex.last_post : ''}"></div></div>
        <div class="hint">Abra o perfil no Instagram e copie os números do topo. Aceita 12500, 12.500 ou 12,5 mil.</div>
        <details class="mt"><summary class="muted">Stories e visitas (só se a dona da conta te passar)</summary><div class="grid g-2 inf-form mt">${INF_M.filter((m) => m.opt).map(field).join('')}</div></details>
        <div class="field mt"><label>Observação (opcional)</label><input class="input" name="note" maxlength="200" value="${esc(ex && ex.note ? ex.note : '')}"></div>
        <div class="foot"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button class="btn btn-gold">Salvar</button></div>
      </form>`, {
      onOpen: (m, close) => {
        const f = m.querySelector('[data-f]');
        f.elements.day.addEventListener('change', () => {
          const e2 = pick(f.elements.day.value);
          m.querySelector('[data-ex]').style.display = e2 ? '' : 'none';
          for (const x of INF_M) f.elements[x.k].value = e2 && e2[x.k] != null ? e2[x.k] : '';
          f.elements.last_post.value = e2 && e2.last_post ? e2.last_post : '';
          f.elements.note.value = e2 && e2.note ? e2.note : '';
        });
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            await api('/api/admin/influ/stats/' + encodeURIComponent(p.handle), { method: 'POST', body: Object.fromEntries(new FormData(f)) });
            close(); toast('Números salvos ✔', 'ok'); loadInflu();
          } catch (ex2) { const er = m.querySelector('[data-err]'); er.textContent = ex2.message; er.classList.add('show'); }
        });
      },
    });
  }
  function histModal(p) {
    let metric = 'followers';
    const rows = p.series.slice().reverse();
    const shown = INF_M.filter((m) => !m.opt || p.series.some((s) => s[m.k] != null));
    modal(`<h2>Evolução · @${esc(p.handle)}</h2><p class="muted" style="margin-top:-6px">${esc(p.who || '')}${p.lastPost ? ' · último post em ' + fmtDay(p.lastPost) : ''}</p>
      <div class="seg inf-seg" data-seg>${shown.map((m) => `<button data-m="${m.k}" class="${m.k === metric ? 'active' : ''}">${m.t}</button>`).join('')}</div>
      <div class="inf-bigchart" data-chart></div>
      <div class="table-wrap" style="max-height:300px;overflow:auto"><table class="inf-table">
        <thead><tr><th>Dia</th><th>Seguid.</th><th>Seguindo</th><th>Posts</th><th>Últ. post</th><th></th></tr></thead>
        <tbody>${rows.length ? rows.map((r, idx) => {
          const prev = rows[idx + 1];
          const df = prev && r.followers != null && prev.followers != null ? r.followers - prev.followers : null;
          return `<tr data-id="${r.id}" data-day="${r.day}"><td><b>${fmtDay(r.day)}</b>${r.note ? `<span class="rep-note">${esc(r.note)}</span>` : ''}</td>
            <td>${fmtN(r.followers)}${df ? `<span class="rep-note ${df > 0 ? 'up' : 'down'}">${df > 0 ? '+' : ''}${nf.format(df)}</span>` : ''}</td>
            <td>${fmtN(r.following)}</td><td>${fmtN(r.posts)}</td><td>${r.last_post ? fmtDay(r.last_post) : '—'}</td>
            <td class="nowrap"><button class="btn btn-ghost btn-sm" data-ed title="Corrigir">✎</button> <button class="btn btn-bad btn-sm" data-rm title="Apagar">✕</button></td></tr>`;
        }).join('') : '<tr><td colspan="6"><div class="empty">Sem números ainda.</div></td></tr>'}</tbody></table></div>
      <div class="foot"><button type="button" class="btn btn-ghost" data-close>Fechar</button><button class="btn btn-gold" data-add>+ Lançar números</button></div>`, {
      onOpen: (m, close) => {
        const draw = () => { const c = m.querySelector('[data-chart]'); c.innerHTML = lineChart(p.series, metric, { w: Math.max(260, c.clientWidth || 640), h: c.clientHeight || 220, axes: true }); };
        draw();
        m.querySelectorAll('[data-seg] button').forEach((b) => b.addEventListener('click', () => {
          metric = b.dataset.m;
          m.querySelectorAll('[data-seg] button').forEach((x) => x.classList.toggle('active', x === b));
          draw();
        }));
        m.querySelector('[data-add]').addEventListener('click', () => { close(); statsModal(p); });
        m.querySelectorAll('[data-ed]').forEach((b) => b.addEventListener('click', () => { close(); statsModal(p, b.closest('tr').dataset.day); }));
        m.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', async () => {
          const tr = b.closest('tr');
          close();
          if (!(await confirmBox(`Apagar os números do dia ${fmtDay(tr.dataset.day)}?`, 'Apagar', true))) return;
          try { await api('/api/admin/influ/stats/' + tr.dataset.id, { method: 'DELETE' }); toast('Apagado', 'ok'); loadInflu(); } catch (ex) { toast(ex.message, 'err'); }
        }));
      },
    });
  }

  // ---------------- CONFIG ----------------
  function wireConfig() {
    $('#cfg-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api('/api/admin/settings', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) });
        defaultGoal = r.settings.weekly_goal;
        document.querySelectorAll('[data-site-name]').forEach((n) => { n.textContent = r.settings.site_name; });
        toast('Configurações salvas!', 'ok');
      } catch (ex) { toast(ex.message, 'err'); }
    });
    $('#tier-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/tiers', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
        e.target.reset(); toast('Meta extra adicionada!', 'ok'); loadConfig();
      } catch (ex) { toast(ex.message, 'err'); }
    });
    $('#copy-link').addEventListener('click', () => A.copy(accessUrl()));
  }
  async function loadConfig() {
    const d = await api('/api/admin/settings');
    const f = $('#cfg-form');
    f.elements.weekly_goal.value = d.settings.weekly_goal;
    f.elements.site_name.value = d.settings.site_name;
    f.elements.message.value = d.settings.message;
    for (const k of ['auto_summary', 'auto_reminder', 'quiet_hours', 'auto_close']) f.elements[k].value = String(d.settings[k]) === '0' ? '0' : '1';
    $('#access-link').textContent = accessUrl();
    const medals = ['🥈', '🥇', '💎', '👑', '🔥'];
    $('#tier-list').innerHTML = d.tiers.length ? d.tiers.map((t, i) => `<div class="tier hit"><div class="medal">${A.ic('award')}</div>
      <div class="info"><b>${esc(t.name)} · ${t.target} aprovados</b><span>${esc(t.reward || 'Sem recompensa definida')}</span></div>
      <button class="btn btn-bad btn-sm" data-del="${t.id}">Remover</button></div>`).join('')
      : '<div class="empty" style="padding:16px">Nenhuma meta extra.</div>';
    $('#tier-list').querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!(await confirmBox('Remover esta meta extra?', 'Remover', true))) return;
      await api('/api/admin/tiers/' + b.dataset.del, { method: 'DELETE' }); loadConfig();
    }));
  }

  // ================= LOG DOS GRUPOS =================
  const glState = { data: null };
  const fmtPhone = (p) => {
    const d = String(p || '');
    if (/^55\d{10,11}$/.test(d)) { const n = d.slice(4); return `(${d.slice(2, 4)}) ${n.slice(0, n.length - 4)}-${n.slice(-4)}`; }
    return d ? '+' + d : '';
  };
  const who = (x) => {
    if (!x) return '<span class="muted">—</span>';
    const name = x.name ? `<b>${esc(x.name)}</b>` : '';
    const ph = x.phone ? `<span class="muted" style="font-size:12px">${esc(fmtPhone(x.phone))}</span>` : (name ? '' : '<span class="muted">número escondido</span>');
    return `${name}${name && ph ? '<br>' : ''}${ph}`;
  };
  function wireGroupLog() {
    ['#gl-person', '#gl-group', '#gl-kind', '#gl-days', '#gl-all'].forEach((id) => $(id).addEventListener('change', loadGroupLog));
    $('#gl-new-person').addEventListener('click', () => personModal(null));
  }
  async function loadGroupLog() {
    const q = new URLSearchParams({ person: $('#gl-person').value, group: $('#gl-group').value, kind: $('#gl-kind').value, days: $('#gl-days').value, all: $('#gl-all').checked ? '1' : '0' });
    let d; try { d = await api('/api/admin/grouplog?' + q); } catch (e) { toast(e.message, 'err'); return; }
    glState.data = d;
    const selP = $('#gl-person'), curP = selP.value;
    selP.innerHTML = '<option value="">Todas as pessoas</option>' + d.people.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    selP.value = d.people.some((p) => String(p.id) === curP) ? curP : '';
    const selG = $('#gl-group'), curG = selG.value;
    const on = d.groups.filter((g) => g.on);
    selG.innerHTML = '<option value="">Todos os grupos</option>' + on.map((g) => `<option value="${esc(g.jid)}">${esc(g.name)}</option>`).join('');
    selG.value = on.some((g) => g.jid === curG) ? curG : '';
    renderGlBoard(d); renderGlList(d); renderGlGroups(d); renderGlClicks(d);
  }
  function renderGlBoard(d) {
    $('#gl-board').innerHTML = d.board.map((b) => `<div class="card stat">
      <div class="k" style="display:flex;justify-content:space-between;gap:8px;align-items:center"><span>${esc(b.name)}</span><button class="btn btn-ghost btn-sm" data-gl-edit="${b.id}">Editar</button></div>
      <div class="v gold-text">${b.added + b.viaLink}</div>
      <div class="s">${b.added} adicionou · ${b.viaLink} pelo link${b.removed ? ` · ${b.removed} removeu` : ''}</div>
      <div class="s" style="margin-top:6px">${b.phone ? esc(fmtPhone(b.phone)) : '<span style="color:#e7a33e">Falta o número do WhatsApp</span>'}</div>
      ${b.phone ? '' : '<div class="s muted" style="font-size:11px">Sem o número não dá pra saber quem foi adicionado por essa pessoa.</div>'}
      <div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">${d.groups.filter((g) => g.on && g.link).map((g) => `<button class="btn btn-gold btn-sm" style="max-width:100%;white-space:normal;text-align:left" data-gl-copy="${esc(d.origin + '/entrar/' + b.slug + '/' + g.key)}">Copiar link · ${esc(g.name.slice(0, 18))}</button>`).join('') || '<span class="s muted" style="font-size:11px">Cole o link do grupo em "Grupos acompanhados" para ganhar o link próprio.</span>'}</div>
    </div>`).join('') || '<div class="card muted">Nenhuma pessoa. Clique em + Pessoa.</div>';
    document.querySelectorAll('[data-gl-edit]').forEach((b) => b.addEventListener('click', () => personModal(d.people.find((p) => String(p.id) === b.dataset.glEdit))));
    document.querySelectorAll('[data-gl-copy]').forEach((b) => b.addEventListener('click', () => A.copy(b.dataset.glCopy)));
  }
  function renderGlList(d) {
    $('#gl-count').textContent = `${d.total} registro(s)`;
    const color = { add: '#7bd88f', link: '#e7c766', request: '#9ab4ff', leave: '#aaa', remove: '#ff7b7b' };
    $('#gl-list').innerHTML = d.events.map((e) => {
      let by = '<span class="muted">—</span>';
      if (e.via) by = `Link de <b>${esc(e.via.name)}</b>`;
      else if (e.kind === 'link') by = '<span class="muted">Link do grupo (não dá pra saber de quem)</span>';
      if (e.author && (e.kind === 'add' || e.kind === 'request')) by = `${e.via ? by + '<br>' : ''}Adicionado por ${who(e.author)}`;
      if (e.author && e.kind === 'remove') by = `Removido por ${who(e.author)}`;
      return `<tr><td>${fmtDate(e.at)}</td><td>${esc(e.group)}</td><td>${who(e.member)}</td>
        <td><span style="color:${color[e.kind] || '#ccc'};font-weight:600">${esc(e.kindLabel)}</span></td><td>${by}</td></tr>`;
    }).join('') || `<tr><td colspan="5" class="muted" style="text-align:center;padding:24px">${$('#gl-all').checked ? 'Nada registrado ainda neste período. O log começa a contar a partir de agora.' : 'Nada das pessoas acompanhadas neste período. Marque "Mostrar todo mundo" para ver tudo.'}</td></tr>`;
  }
  function renderGlGroups(d) {
    const box = $('#gl-groups');
    if (!d.groups.length) { box.innerHTML = '<p class="muted">O bot ainda não listou os grupos. Confira se o WhatsApp está conectado na aba Prospects.</p>'; return; }
    box.innerHTML = `<p class="muted" style="margin-top:0;font-size:13px">Ligue os grupos que quer acompanhar. "Influências e Marketing" e os grupos que começam com "GR" já ligam sozinhos. O seu número precisa estar no grupo.</p>` +
      d.groups.map((g) => `<div class="row" style="gap:8px;align-items:center;padding:8px 0;border-top:1px solid rgba(255,255,255,.06);flex-wrap:wrap">
        <label class="row grow" style="margin:0;gap:8px"><input type="checkbox" class="checkbox" data-gl-on="${esc(g.jid)}" ${g.on ? 'checked' : ''}> <b>${esc(g.name)}</b></label>
        ${g.on ? `<input class="input" style="flex:1 1 260px" placeholder="Link do grupo: https://chat.whatsapp.com/..." value="${esc(g.link)}" data-gl-link="${esc(g.jid)}">` : ''}
      </div>`).join('');
    box.querySelectorAll('[data-gl-on]').forEach((c) => c.addEventListener('change', async () => {
      try { await api('/api/admin/grouplog/groups', { method: 'PUT', body: { jid: c.dataset.glOn, on: c.checked } }); loadGroupLog(); } catch (e) { toast(e.message, 'err'); }
    }));
    box.querySelectorAll('[data-gl-link]').forEach((i) => i.addEventListener('change', async () => {
      try { await api('/api/admin/grouplog/groups', { method: 'PUT', body: { jid: i.dataset.glLink, link: i.value } }); toast('Link salvo.', 'ok'); loadGroupLog(); } catch (e) { toast(e.message, 'err'); }
    }));
  }
  function renderGlClicks(d) {
    $('#gl-clicks').innerHTML = d.clicks.length ? `<div class="table-wrap"><table class="wa-table"><thead><tr><th>Quando</th><th>Quem</th><th>Link de</th><th>Entrou?</th></tr></thead><tbody>${d.clicks.map((c) => `<tr>
      <td>${fmtDate(c.at)}</td><td>${c.name ? `<b>${esc(c.name)}</b><br>` : ''}<span class="muted" style="font-size:12px">${esc(fmtPhone(c.phone))}</span></td>
      <td>${esc(c.person || '—')}<br><span class="muted" style="font-size:12px">${esc(c.group)}</span></td>
      <td>${c.joinedAt ? `<span style="color:#7bd88f">Sim</span> <span class="muted" style="font-size:12px">${fmtDate(c.joinedAt)}</span>` : '<span class="muted">Ainda não</span>'}</td></tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">Ninguém abriu os links ainda. Copie o link de cada pessoa nos cartões lá em cima e mande para ela divulgar.</p>';
  }
  function personModal(p) {
    const close = modal(`<h2>${p ? 'Editar ' + esc(p.name) : 'Nova pessoa'}</h2>
      <form id="gl-pf">
        <div class="field"><label>Nome</label><input class="input" name="name" maxlength="40" required value="${esc(p ? p.name : '')}"></div>
        <div class="field"><label>WhatsApp da pessoa (com DDD)</label><input class="input" name="phone" inputmode="tel" placeholder="19 99999-9999" value="${esc(p && p.phone ? fmtPhone(p.phone) : '')}"><div class="hint">É pelo número que o sistema sabe quem essa pessoa adicionou no grupo.</div></div>
        <div class="row" style="gap:8px;justify-content:space-between;margin-top:14px">
          ${p ? '<button type="button" class="btn btn-bad btn-sm" id="gl-pdel">Remover</button>' : '<span></span>'}
          <button class="btn btn-gold">Salvar</button></div>
      </form>`);
    const form = document.getElementById('gl-pf');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = { name: form.elements.name.value, phone: form.elements.phone.value };
      try {
        await api('/api/admin/grouplog/people' + (p ? '/' + p.id : ''), { method: p ? 'PUT' : 'POST', body });
        toast('Salvo.', 'ok'); close(); loadGroupLog();
      } catch (err) { toast(err.message, 'err'); }
    });
    const del = document.getElementById('gl-pdel');
    if (del) del.addEventListener('click', async () => {
      close();
      if (!(await confirmBox(`Remover ${p.name} do log?`, 'Remover', true))) return;
      try { await api('/api/admin/grouplog/people/' + p.id, { method: 'DELETE' }); loadGroupLog(); } catch (err) { toast(err.message, 'err'); }
    });
  }
})();
