(function () {
  'use strict';

  var root = document.getElementById('support-chat-admin');
  if (!root) return;

  var api = '/admin/support-chat';
  var ui = {};
  [
    'workspace', 'connection', 'search', 'filter', 'inbox-count', 'inbox-error',
    'inbox-error-text', 'inbox-retry', 'inbox-empty', 'conversations', 'inbox-more', 'load-conversations', 'welcome',
    'detail', 'back', 'person-name', 'person-contact', 'person-status',
    'toggle-status', 'thread-error', 'thread-error-text', 'thread-retry',
    'history', 'load-older', 'messages-empty', 'messages', 'reply-form',
    'reply', 'reply-count', 'send', 'form-error', 'closed-hint'
  ].forEach(function (name) { ui[name] = document.getElementById('chat-' + name); });

  var state = {
    conversations: [], selectedId: null, generation: 0, conversation: null,
    messages: [], messageNodes: new Map(), drafts: new Map(), attempts: new Map(),
    sending: new Set(), changingStatus: new Set(), formErrors: new Map(),
    readThrough: new Map(), readPending: new Set(), readAttemptAt: new Map(), confirmedAttempts: new Set(),
    csrfToken: '', hasOlder: false, beforeSequence: null, threadLoaded: false,
    threadBusy: false, listController: null, threadController: null,
    listError: '', threadError: '', listSignature: '',
    listFilterSignature: '', loadedListLimit: 100, hasMoreConversations: false,
    pollTimer: null, searchTimer: null, refreshBusy: false, stopped: false
  };

  var dateFormat = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  var listDateFormat = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
  });

  function element(tag, className, value) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = String(value);
    return node;
  }

  function string(value) { return value == null ? '' : String(value); }
  function sameId(left, right) { return string(left) === string(right); }
  function sequence(message) { return Number(message.sequence) || 0; }
  function latestLoaded() { return state.messages.reduce(function (latest, message) { return Math.max(latest, sequence(message)); }, 0); }
  function isCurrent(id, generation) { return sameId(state.selectedId, id) && state.generation === generation; }
  function nearBottom() { return ui.history.scrollHeight - ui.history.scrollTop - ui.history.clientHeight < 100; }
  function visibleThread() { return document.visibilityState === 'visible' && state.selectedId && ui.workspace.classList.contains('has-selection'); }

  function formattedDate(value, short) {
    var date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : (short ? listDateFormat : dateFormat).format(date);
  }

  function timeElement(value, className, short) {
    var node = element('time', className, formattedDate(value, short) + (short ? '' : ' МСК'));
    var date = new Date(value);
    if (!Number.isNaN(date.getTime())) node.dateTime = date.toISOString();
    return node;
  }

  function statusLabel(status) { return status === 'closed' ? 'Закрыт' : 'Открыт'; }
  function statusNode(status) { return element('span', 'support-chat-status' + (status === 'closed' ? ' is-closed' : ''), statusLabel(status)); }

  function updateConnection() {
    var failed = Boolean(state.listError || state.threadError);
    ui.connection.classList.toggle('is-error', failed);
    ui.connection.textContent = document.visibilityState !== 'visible'
      ? 'Обновление приостановлено'
      : failed ? 'Ошибка связи · повторяем каждые 5 сек' : 'Обновление каждые 5 сек';
  }

  function errorMessage(error) {
    return error && error.message ? error.message : 'Не удалось связаться с сервером. Проверьте подключение и повторите попытку.';
  }

  function showListError(message) {
    state.listError = message;
    ui['inbox-error-text'].textContent = message;
    ui['inbox-error'].hidden = !message;
    updateConnection();
  }

  function showThreadError(message) {
    state.threadError = message;
    ui['thread-error-text'].textContent = message;
    ui['thread-error'].hidden = !message;
    updateConnection();
  }

  async function request(path, options) {
    options = options || {};
    var controller = new AbortController();
    var timedOut = false;
    var externalSignal = options.signal;
    var abort = function () { controller.abort(); };
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', abort, { once: true });
    }
    var timer = window.setTimeout(function () { timedOut = true; controller.abort(); }, 20000);
    try {
      var fetchOptions = {
        method: options.body ? 'POST' : 'GET', credentials: 'same-origin',
        headers: { Accept: 'application/json' }, signal: controller.signal, cache: 'no-store'
      };
      if (options.body) {
        fetchOptions.headers['Content-Type'] = 'application/json';
        fetchOptions.body = JSON.stringify(Object.assign({}, options.body, { csrfToken: state.csrfToken }));
      }
      var response = await fetch(api + path, fetchOptions);
      if (response.status === 401 || response.redirected) {
        throw new Error('Сессия завершена. Обновите страницу и войдите в админку снова.');
      }
      var payload;
      try { payload = await response.json(); }
      catch (_) { throw new Error('Сервер вернул неожиданный ответ. Повторите загрузку.'); }
      if (!response.ok) {
        var fallback = response.status === 403
          ? 'Нет доступа или сессия устарела. Обновите страницу.'
          : 'Не удалось выполнить запрос. Повторите попытку.';
        throw new Error(typeof payload.error === 'string' ? payload.error : typeof payload.message === 'string' ? payload.message : fallback);
      }
      if (!payload || typeof payload !== 'object') throw new Error('Сервер вернул неожиданный ответ. Повторите загрузку.');
      if (typeof payload.csrfToken === 'string') state.csrfToken = payload.csrfToken;
      return payload;
    } catch (error) {
      if (timedOut) throw new Error('Сервер не ответил вовремя. Повторите попытку.');
      if (error.name === 'AbortError') throw error;
      if (error instanceof TypeError) throw new Error('Нет связи с сервером. Проверьте подключение и повторите попытку.');
      throw error;
    } finally {
      window.clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', abort);
    }
  }

  function renderConversations() {
    var signature = JSON.stringify([state.selectedId, state.conversations]);
    if (signature === state.listSignature) return;
    state.listSignature = signature;
    var focusedId = document.activeElement && document.activeElement.dataset.conversationId;
    var fragment = document.createDocumentFragment();
    state.conversations.forEach(function (conversation) {
      var item = element('li');
      var button = element('button', 'support-chat-conversation');
      button.type = 'button';
      button.dataset.conversationId = string(conversation.id);
      if (sameId(conversation.id, state.selectedId)) button.setAttribute('aria-current', 'true');
      var top = element('span', 'support-chat-conversation__top');
      top.append(element('strong', 'support-chat-conversation__name', conversation.visitorName || 'Посетитель'));
      var lastMessage = conversation.lastMessage;
      var date = conversation.lastMessageAt || (lastMessage && lastMessage.createdAt) || conversation.createdAt;
      if (date) top.append(timeElement(date, 'support-chat-conversation__time', true));
      button.append(top);
      button.append(element('span', 'support-chat-conversation__contact', conversation.visitorContact || 'Контакт не указан'));
      var prefix = lastMessage && lastMessage.senderType !== 'visitor' ? (lastMessage.senderName || 'Сотрудник') + ': ' : '';
      button.append(element('span', 'support-chat-conversation__preview', lastMessage ? prefix + string(lastMessage.body) : 'Сообщений пока нет'));
      var bottom = element('span', 'support-chat-conversation__bottom');
      bottom.append(statusNode(conversation.status));
      var unread = Number(conversation.unreadCount) || 0;
      if (unread > 0) {
        var badge = element('span', 'support-chat-unread', unread > 99 ? '99+' : unread);
        badge.setAttribute('aria-label', 'Непрочитанных сообщений: ' + unread);
        bottom.append(badge);
      }
      button.append(bottom);
      button.addEventListener('click', function () { selectConversation(conversation); });
      item.append(button);
      fragment.append(item);
    });
    ui.conversations.replaceChildren(fragment);
    ui['inbox-count'].textContent = string(state.conversations.length);
    ui['inbox-empty'].hidden = state.conversations.length > 0;
    ui['inbox-empty'].textContent = ui.search.value.trim() ? 'По вашему запросу диалогов нет.' : 'В этой категории пока нет диалогов.';
    if (focusedId) {
      var matching = Array.from(ui.conversations.querySelectorAll('button')).find(function (button) { return button.dataset.conversationId === focusedId; });
      if (matching) matching.focus({ preventScroll: true });
    }
  }

  async function loadConversations() {
    if (state.stopped) return;
    if (state.listController) state.listController.abort();
    var controller = new AbortController();
    state.listController = controller;
    var status = ui.filter.value;
    var search = ui.search.value.trim();
    var filterSignature = JSON.stringify([status, search]);
    if (filterSignature !== state.listFilterSignature) {
      state.listFilterSignature = filterSignature;
      state.loadedListLimit = 100;
    }
    var requestedPages = Math.ceil(state.loadedListLimit / 100);
    ui['load-conversations'].disabled = true;
    ui['load-conversations'].textContent = 'Загрузка…';
    try {
      var conversations = new Map();
      var offset = 0;
      var hasMore = false;
      for (var page = 0; page < requestedPages; page += 1) {
        var query = new URLSearchParams({ status: status, q: search, offset: string(offset) });
        var payload = await request('/conversations?' + query.toString(), { signal: controller.signal });
        if (state.listController !== controller || controller.signal.aborted) return;
        if (!Array.isArray(payload.conversations)) throw new Error('Не удалось получить список диалогов. Повторите загрузку.');
        payload.conversations.forEach(function (conversation) { conversations.set(string(conversation.id), conversation); });
        hasMore = Boolean(payload.hasMore);
        if (!hasMore) break;
        var nextOffset = Number(payload.nextOffset);
        if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) {
          throw new Error('Не удалось получить следующую страницу диалогов. Повторите загрузку.');
        }
        offset = nextOffset;
      }
      state.conversations = Array.from(conversations.values());
      state.hasMoreConversations = hasMore;
      ui['inbox-more'].hidden = !hasMore;
      renderConversations();
      showListError('');
      updateComposer();
    } catch (error) {
      if (error.name !== 'AbortError' && state.listController === controller) {
        showListError(errorMessage(error));
        if (!state.conversations.length) ui['inbox-empty'].textContent = 'Список диалогов пока недоступен.';
      }
    } finally {
      if (state.listController === controller) {
        state.listController = null;
        ui['load-conversations'].disabled = false;
        ui['load-conversations'].textContent = 'Загрузить ещё диалоги';
      }
    }
  }

  function updateHeader() {
    var conversation = state.conversation;
    if (!conversation) return;
    ui['person-name'].textContent = conversation.visitorName || 'Посетитель';
    ui['person-contact'].textContent = conversation.visitorContact || 'Контакт не указан';
    ui['person-status'].textContent = statusLabel(conversation.status);
    ui['person-status'].classList.toggle('is-closed', conversation.status === 'closed');
    ui['toggle-status'].textContent = state.changingStatus.has(state.selectedId) ? 'Сохранение…' : conversation.status === 'closed' ? 'Открыть диалог' : 'Закрыть диалог';
    ui['toggle-status'].disabled = !state.threadLoaded || !state.csrfToken || state.changingStatus.has(state.selectedId) || state.sending.has(state.selectedId);
    ui['closed-hint'].hidden = conversation.status !== 'closed';
  }

  function updateComposer() {
    var id = state.selectedId;
    var sending = state.sending.has(id);
    var closed = state.conversation && state.conversation.status === 'closed';
    ui.reply.disabled = !id || !state.threadLoaded || !state.csrfToken || sending || closed || state.changingStatus.has(id);
    ui.send.disabled = ui.reply.disabled || !ui.reply.value.trim();
    ui.send.textContent = sending ? 'Отправка…' : state.attempts.has(id) ? 'Повторить отправку' : 'Отправить';
    ui['reply-count'].textContent = ui.reply.value.length + ' / 4000';
    ui['form-error'].textContent = state.formErrors.get(id) || '';
    ui['form-error'].hidden = !state.formErrors.get(id);
    updateHeader();
  }

  function messageNode(message) {
    var staff = message.senderType !== 'visitor';
    var node = element('li', 'support-chat-message' + (staff ? ' is-staff' : ''));
    var fallback = staff ? 'Сотрудник' : state.conversation.visitorName || 'Посетитель';
    var label = string(message.senderName || fallback) + ' · ' + (staff ? 'Сотрудник' : 'Посетитель');
    node.append(element('span', 'support-chat-message__sender', label));
    node.append(element('p', 'support-chat-message__body', message.body || ''));
    node.append(timeElement(message.createdAt, 'support-chat-message__time', false));
    return node;
  }

  function reconcileSentMessage(message) {
    if (message.senderType === 'visitor' || !message.clientMessageId) return;
    state.confirmedAttempts.add(message.clientMessageId);
    var attempt = state.attempts.get(state.selectedId);
    if (!attempt || attempt.clientMessageId !== message.clientMessageId) return;
    state.attempts.delete(state.selectedId);
    state.formErrors.delete(state.selectedId);
    if (ui.reply.value.trim() === attempt.body) {
      ui.reply.value = '';
      state.drafts.set(state.selectedId, '');
    }
  }

  function mergeMessages(incoming, mode) {
    var wasNearBottom = nearBottom();
    var previousHeight = ui.history.scrollHeight;
    var previousTop = ui.history.scrollTop;
    var bySequence = new Map(state.messages.map(function (message) { return [sequence(message), message]; }));
    incoming.forEach(function (message) {
      if (sequence(message) > 0) bySequence.set(sequence(message), message);
      reconcileSentMessage(message);
    });
    state.messages = Array.from(bySequence.values()).sort(function (left, right) { return sequence(left) - sequence(right); });
    var fragment = document.createDocumentFragment();
    state.messages.forEach(function (message) {
      var key = sequence(message);
      var existing = state.messageNodes.get(key);
      if (!existing) {
        existing = messageNode(message);
        state.messageNodes.set(key, existing);
      }
      fragment.append(existing);
    });
    ui.messages.replaceChildren(fragment);
    ui['messages-empty'].hidden = state.messages.length > 0;
    ui['messages-empty'].textContent = 'Сообщений пока нет. Можно начать переписку.';
    if (mode === 'before') ui.history.scrollTop = previousTop + ui.history.scrollHeight - previousHeight;
    else if (mode === 'initial' || wasNearBottom) ui.history.scrollTop = ui.history.scrollHeight;
  }

  function cancelThreadRead() {
    if (state.threadController) state.threadController.abort();
    state.threadController = null;
    state.threadBusy = false;
  }

  async function loadThread(mode) {
    if (!state.selectedId || state.stopped || state.threadBusy) return;
    var id = state.selectedId;
    var generation = state.generation;
    var controller = new AbortController();
    state.threadController = controller;
    state.threadBusy = true;
    ui['load-older'].disabled = true;
    try {
      var nextMode = mode;
      var pages = 0;
      var more;
      do {
        var previousLatest = latestLoaded();
        var query = new URLSearchParams();
        if (nextMode === 'after' && previousLatest > 0) query.set('after', string(previousLatest));
        if (nextMode === 'before' && state.beforeSequence) query.set('before', string(state.beforeSequence));
        var payload = await request('/conversations/' + encodeURIComponent(id) + '/messages' + (query.size ? '?' + query.toString() : ''), { signal: controller.signal });
        if (!isCurrent(id, generation) || controller.signal.aborted) return;
        if (!Array.isArray(payload.messages) || !payload.conversation) throw new Error('Не удалось получить сообщения. Повторите загрузку.');
        state.conversation = payload.conversation;
        if (nextMode !== 'after') {
          state.hasOlder = Boolean(payload.hasOlder);
          var firstSequence = payload.messages.reduce(function (first, message) { return Math.min(first, sequence(message) || Infinity); }, Infinity);
          state.beforeSequence = Number(payload.beforeSequence) || (Number.isFinite(firstSequence) ? firstSequence : null);
        }
        mergeMessages(payload.messages, nextMode);
        state.threadLoaded = true;
        ui['load-older'].hidden = !state.hasOlder;
        updateComposer();
        showThreadError('');
        more = nextMode !== 'before' && Boolean(payload.hasMore) && latestLoaded() > previousLatest;
        nextMode = 'after';
        pages += 1;
      } while (more && pages < 10 && document.visibilityState === 'visible');
      if (mode !== 'before') markRead();
    } catch (error) {
      if (error.name !== 'AbortError' && isCurrent(id, generation)) {
        showThreadError(errorMessage(error));
        if (!state.threadLoaded) ui['messages-empty'].textContent = 'Сообщения пока недоступны.';
      }
    } finally {
      if (isCurrent(id, generation) && state.threadController === controller) {
        state.threadController = null;
        state.threadBusy = false;
        ui['load-older'].disabled = false;
      }
    }
  }

  function selectConversation(conversation) {
    if (sameId(state.selectedId, conversation.id)) {
      ui.workspace.classList.add('has-selection');
      markRead();
      return;
    }
    if (state.selectedId) state.drafts.set(state.selectedId, ui.reply.value);
    cancelThreadRead();
    state.selectedId = string(conversation.id);
    state.generation += 1;
    state.conversation = conversation;
    state.messages = [];
    state.messageNodes.clear();
    state.threadBusy = false;
    state.threadLoaded = false;
    state.hasOlder = false;
    state.beforeSequence = null;
    ui.messages.replaceChildren();
    ui['messages-empty'].hidden = false;
    ui['messages-empty'].textContent = 'Загрузка сообщений…';
    ui['load-older'].hidden = true;
    ui.reply.value = state.drafts.get(state.selectedId) || '';
    ui.welcome.hidden = true;
    ui.detail.hidden = false;
    ui.workspace.classList.add('has-selection');
    showThreadError('');
    updateComposer();
    renderConversations();
    if (window.matchMedia('(max-width: 680px)').matches) ui['person-name'].focus({ preventScroll: true });
    loadThread('initial');
  }

  async function markRead() {
    var id = state.selectedId;
    var through = latestLoaded();
    if (!visibleThread() || !nearBottom() || !state.threadLoaded || !state.csrfToken || !through || state.readPending.has(id)) return;
    if ((state.readThrough.get(id) || 0) >= through || Date.now() - (state.readAttemptAt.get(id) || 0) < 4000) return;
    state.readPending.add(id);
    state.readAttemptAt.set(id, Date.now());
    try {
      await request('/conversations/' + encodeURIComponent(id) + '/read', { body: { throughSequence: through } });
      state.readThrough.set(id, Math.max(state.readThrough.get(id) || 0, through));
      state.conversations.forEach(function (conversation) {
        if (sameId(conversation.id, id) && Number(conversation.latestSequence) <= through) conversation.unreadCount = 0;
      });
      renderConversations();
    } catch (_) {
      // The next visible poll retries; a read failure never changes the loaded history.
    } finally { state.readPending.delete(id); }
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    var hex = Array.from(bytes, function (byte) { return byte.toString(16).padStart(2, '0'); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  async function sendReply(event) {
    event.preventDefault();
    var id = state.selectedId;
    var body = ui.reply.value.trim();
    if (!id || ui.send.disabled || !body || body.length > 4000) return;
    var attempt = state.attempts.get(id);
    if (!attempt || attempt.body !== body) {
      attempt = { body: body, clientMessageId: uuid() };
      state.attempts.set(id, attempt);
    }
    state.sending.add(id);
    state.formErrors.delete(id);
    updateComposer();
    try {
      await request('/conversations/' + encodeURIComponent(id) + '/messages', { body: attempt });
      state.attempts.delete(id);
      state.drafts.set(id, '');
      state.confirmedAttempts.add(attempt.clientMessageId);
      if (sameId(state.selectedId, id)) {
        if (ui.reply.value.trim() === body) ui.reply.value = '';
        cancelThreadRead();
        await loadThread(state.threadLoaded ? 'after' : 'initial');
        if (sameId(state.selectedId, id)) {
          ui.history.scrollTop = ui.history.scrollHeight;
          markRead();
        }
      }
      loadConversations();
    } catch (error) {
      if (!state.confirmedAttempts.has(attempt.clientMessageId)) {
        state.formErrors.set(id, errorMessage(error) + ' Повторите отправку того же текста: повторная попытка не создаст копию сообщения.');
      }
    } finally {
      state.sending.delete(id);
      if (sameId(state.selectedId, id)) {
        updateComposer();
        if (!ui.reply.disabled) ui.reply.focus({ preventScroll: true });
      }
    }
  }

  async function toggleStatus() {
    var id = state.selectedId;
    if (!id || ui['toggle-status'].disabled) return;
    var status = state.conversation.status === 'closed' ? 'open' : 'closed';
    state.changingStatus.add(id);
    state.formErrors.delete(id);
    updateComposer();
    try {
      await request('/conversations/' + encodeURIComponent(id) + '/status', { body: { status: status } });
      if (sameId(state.selectedId, id)) {
        cancelThreadRead();
        state.conversation.status = status;
        loadThread(state.threadLoaded ? 'after' : 'initial');
      }
      loadConversations();
    } catch (error) { state.formErrors.set(id, errorMessage(error)); }
    finally {
      state.changingStatus.delete(id);
      if (sameId(state.selectedId, id)) updateComposer();
    }
  }

  function schedulePoll() {
    window.clearTimeout(state.pollTimer);
    if (!state.stopped && document.visibilityState === 'visible') state.pollTimer = window.setTimeout(refresh, 5000);
  }

  async function refresh() {
    if (state.stopped || document.visibilityState !== 'visible') return;
    if (state.refreshBusy) { schedulePoll(); return; }
    state.refreshBusy = true;
    try {
      await Promise.all([
        state.listController ? Promise.resolve() : loadConversations(),
        state.selectedId ? loadThread(state.threadLoaded ? 'after' : 'initial') : Promise.resolve()
      ]);
      markRead();
    } finally { state.refreshBusy = false; schedulePoll(); }
  }

  ui.reply.addEventListener('input', function () {
    state.drafts.set(state.selectedId, ui.reply.value);
    var attempt = state.attempts.get(state.selectedId);
    if (attempt && attempt.body !== ui.reply.value.trim()) {
      state.attempts.delete(state.selectedId);
      state.formErrors.delete(state.selectedId);
    }
    updateComposer();
  });
  ui['reply-form'].addEventListener('submit', sendReply);
  ui['toggle-status'].addEventListener('click', toggleStatus);
  ui['load-older'].addEventListener('click', function () { loadThread('before'); });
  ui['thread-retry'].addEventListener('click', function () { loadThread(state.threadLoaded ? 'after' : 'initial'); });
  ui['inbox-retry'].addEventListener('click', loadConversations);
  ui['load-conversations'].addEventListener('click', function () {
    if (ui['load-conversations'].disabled || !state.hasMoreConversations) return;
    state.loadedListLimit += 100;
    loadConversations();
  });
  ui.history.addEventListener('scroll', markRead, { passive: true });
  ui.filter.addEventListener('change', loadConversations);
  ui.search.addEventListener('input', function () {
    window.clearTimeout(state.searchTimer);
    if (state.listController) state.listController.abort();
    state.searchTimer = window.setTimeout(loadConversations, 300);
  });
  ui.back.addEventListener('click', function () {
    ui.workspace.classList.remove('has-selection');
    var button = Array.from(ui.conversations.querySelectorAll('button')).find(function (node) { return node.dataset.conversationId === state.selectedId; });
    if (button) button.focus({ preventScroll: true });
    else ui.search.focus({ preventScroll: true });
  });
  document.addEventListener('visibilitychange', function () {
    window.clearTimeout(state.pollTimer);
    if (document.visibilityState === 'visible') refresh();
    else {
      if (state.listController) state.listController.abort();
      if (state.threadController) state.threadController.abort();
    }
    updateConnection();
  });
  window.addEventListener('pagehide', function () {
    state.stopped = true;
    window.clearTimeout(state.pollTimer);
    window.clearTimeout(state.searchTimer);
    if (state.listController) state.listController.abort();
    if (state.threadController) state.threadController.abort();
  });
  window.addEventListener('pageshow', function (event) {
    if (event.persisted) { state.stopped = false; refresh(); }
  });

  refresh();
})();
