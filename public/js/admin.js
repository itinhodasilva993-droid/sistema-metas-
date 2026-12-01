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
  };

  document.addEventListener('DOMContentLoaded', async () => {
    const st = await A.initShell();
    if (!st) return;
    const show = A.setupTabs((name) => loaders[name] && loaders[name]());
    document.addEventListener('click', (e) => { const g = e.target.closest('[data-go]'); if (g) show(g.dataset.go); });
    await loadUsersQuiet();
    refreshBadge();
    setInterval(refreshBadge, 30000);
    wireQueue(); wireHistory(); wireRanking(); wireConfig(); wireWhatsApp();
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
    ].map(([k, v, s, i, go]) => `<div class="card stat${go ? ' clickable' : ''}"${go ? ` data-go="${go}"` : ''}><div class="ico">${i}</div><div class="k">${k}</div><div class="v gold-text">${v}</div><div class="s">${s}</div></div>`).join('');
    A.renderHighlights($('#d-hl'), d.highlights);
    $('#d-hit').textContent = `${d.hitCount} de ${d.members} bateram`;
    const team = $('#d-team');
    A.renderRanking(null, team, d.ranking, { details: true });
    if (!d.ranking.length) team.innerHTML = '<div class="empty"><div class="e">👥</div>Crie a primeira participante na aba <a href="#participantes" data-go="participantes">Participantes</a>.</div>';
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
    A.pager($('#q-pager'), d.page, d.pages, (p) => { qState.page = p; loadQueue(); });
    $('#badge-pending').textContent = d.total; $('#badge-pending').dataset.n = d.total;
    $('#q-count').textContent = d.total ? `${d.total} perfi${d.total === 1 ? 'l esperando' : 's esperando'}. Toque no @ para abrir o Instagram, depois aprove ou recuse.` : 'Nenhum perfil esperando agora.';
  }

  function renderQueue() {
    const list = $('#q-list');
    $('#q-bulk-ok').disabled = $('#q-bulk-no').disabled = qState.selected.size === 0;
    $('#q-all').checked = qState.items.length > 0 && qState.selected.size === qState.items.length;
    if (!qState.items.length) {
      list.innerHTML = '<div class="empty" style="grid-column:1/-1"><div class="e">✨</div>Tudo avaliado! Nenhum perfil aguardando.</div>';
      return;
    }
    list.innerHTML = qState.items.map((s) => `<div class="q-card ${qState.selected.has(s.id) ? 'selected' : ''}" data-id="${s.id}">
      <div class="q-top"><label class="row" style="margin:0;gap:8px"><input type="checkbox" class="checkbox" data-sel ${qState.selected.has(s.id) ? 'checked' : ''}>
        <span class="q-meta">Enviado por <b>${esc(s.user_name)}</b></span></label><span class="q-meta">${fmtDate(s.created_at)}</span></div>
      <a class="q-open" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" data-open><span class="ig-link"><span class="ig">◎</span></span>@${esc(s.handle)} <span class="dim">↗</span></a>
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
            showCreds('Conta criada ✨', body.name, r.username, r.password);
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
    ['#wa-f-group', '#wa-f-status', '#wa-f-rep'].forEach((s) => $(s).addEventListener('change', loadWaProfiles));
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
      ['Repetidos', st.repeated, 'não contam na meta', '♻'],
      ['Meninas na meta', `${st.girlsHit}/${st.girls}`, 'bateram a meta do dia', '🏆'],
      ['Grupos na meta', `${st.groupsHit}/${st.groups}`, 'todas do grupo bateram', '👥'],
    ].map(([k, v, s, i]) => `<div class="card stat"><div class="ico">${i}</div><div class="k">${k}</div><div class="v gold-text">${v}</div><div class="s">${s}</div></div>`).join('');
    renderWaGroups(d);
    renderWaBoard(d);
    const sel = $('#wa-f-group'); const cur = sel.value;
    sel.innerHTML = '<option value="">Todos os grupos</option>' + d.groups.map((g) => `<option value="${g.id}">${esc(g.name)}${g.active ? '' : ' (desligado)'}</option>`).join('');
    sel.value = d.groups.some((g) => String(g.id) === cur) ? cur : '';
    loadWaProfiles();
  }
  function renderWaConn(d) {
    const w = d.webhook;
    const recent = w.lastHit && Date.now() - w.lastHit < 6 * 3600000;
    const state = !w.lastHit ? '<span class="dot wait"></span>Ainda não chegou nenhuma mensagem da Z-API'
      : `<span class="dot ${recent ? 'on' : 'wait'}"></span>Última mensagem recebida ${ago(w.lastHit)}`;
    $('#wa-conn').innerHTML = `<div class="wa-conn-top"><div><div class="tg-k">Conexão com o WhatsApp</div><div style="margin-top:6px">${state}</div></div></div>
      <details ${w.lastHit ? '' : 'open'}><summary>Como conectar (endereço do webhook)</summary>
        <ol>
          <li>Na Z-API, crie uma instância e leia o QR code com o seu WhatsApp (Aparelhos conectados → Conectar aparelho).</li>
          <li>Em <b>Webhooks</b>, cole o endereço abaixo no campo <b>"Ao receber"</b> e salve.</li>
          <li>Só contam os grupos com nome <b>"Prospect da ..."</b>. Eles aparecem aqui <b>ligados</b> sozinhos no primeiro @. Os outros grupos (família, amigos) são ignorados.</li>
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
    const rot = $('#wa-rotate');
    if (rot) rot.addEventListener('click', async () => {
      if (!(await confirmBox('Gerar um endereço novo? O antigo para de funcionar e você vai precisar colar o novo na Z-API.', 'Gerar novo', true))) return;
      try { await api('/api/admin/whatsapp/token', { method: 'POST' }); toast('Endereço novo gerado. Cole na Z-API.', 'ok'); loadWhatsApp(); } catch (e) { toast(e.message, 'err'); }
    });
  }
  function renderWaGroups(d) {
    const box = $('#wa-groups');
    if (!d.groups.length) { box.innerHTML = '<div class="empty"><div class="e">💬</div>Nenhum grupo ainda. Assim que alguém mandar um @ num grupo "Prospect da ...", ele aparece aqui.</div>'; return; }
    box.innerHTML = d.groups.map((g) => {
      const pct = g.target ? Math.min(100, Math.round((g.valid / g.target) * 100)) : 0;
      return `<div class="wa-group ${g.active ? '' : 'off'}" data-id="${g.id}">
        <div class="wa-g-top"><div style="min-width:0"><div class="wa-g-name">${esc(g.name)}</div>
          <div class="wa-g-sub">${g.active ? `${g.valid}/${g.target} hoje · meta ${g.daily_goal} por menina · ${g.peopleHit}/${g.people} bateram` : 'Desligado: não conta nada'}</div></div>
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
        ${b.hit ? '<span class="status bateu">Bateu</span>' : `<span class="status faltam">Faltam ${b.goal - b.valid}</span>`}
        ${b.repeated ? `<span class="rp">${b.repeated} repetido${b.repeated > 1 ? 's' : ''}</span>` : ''}</div></div>`).join('');
  }
  async function loadWaProfiles() {
    const params = new URLSearchParams({ day: waState.day, group: $('#wa-f-group').value, status: $('#wa-f-status').value, repeated: $('#wa-f-rep').value });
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
    $('#tier-list').innerHTML = d.tiers.length ? d.tiers.map((t, i) => `<div class="tier hit"><div class="medal">${medals[i] || '★'}</div>
      <div class="info"><b>${esc(t.name)} · ${t.target} aprovados</b><span>${esc(t.reward || 'Sem recompensa definida')}</span></div>
      <button class="btn btn-bad btn-sm" data-del="${t.id}">Remover</button></div>`).join('')
      : '<div class="empty" style="padding:16px">Nenhuma meta extra.</div>';
    $('#tier-list').querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!(await confirmBox('Remover esta meta extra?', 'Remover', true))) return;
      await api('/api/admin/tiers/' + b.dataset.del, { method: 'DELETE' }); loadConfig();
    }));
  }
})();
