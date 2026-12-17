// Jarvis Notification & Alert Manager
// Handles both in-app (setInterval) and server-push (background) notifications
import { store } from './store.js';

// Shown in the push diagnostics to confirm which build the phone is running
const APP_BUILD = '2026-12-16';

// VAPID public key — matches the private key stored in Vercel env vars
const VAPID_PUBLIC_KEY = 'BPl9N1_g5KBgCsi5UrTlbtqV2CLzSUkaBe70FLl1AuLm0mfxim5hZH0zWPKgm3o1u_cf8zM8gTf2uYvSyeLfLIQ';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

/** Returns (or creates) a stable anonymous user ID stored in localStorage */
function getUserId() {
  let id = localStorage.getItem('jarvis_push_user_id');
  if (!id) {
    id = 'u_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    localStorage.setItem('jarvis_push_user_id', id);
  }
  return id;
}

class NotificationManager {
  constructor() {
    this.notifiedEvents = new Set(this.loadNotifiedEvents());
    this.monitoringInterval = null;
    this.audioCtx = null;
    this.pushSubscription = null; // Web Push subscription object
  }

  // ── Persistence helpers ─────────────────────────────────────────────────────

  loadNotifiedEvents() {
    try {
      return JSON.parse(localStorage.getItem('jarvis_notified_events') || '[]');
    } catch {
      return [];
    }
  }

  saveNotifiedEvents() {
    try {
      localStorage.setItem('jarvis_notified_events', JSON.stringify([...this.notifiedEvents].slice(-50)));
    } catch (e) {
      console.warn('Error guardando historial de notificaciones:', e);
    }
  }

  // ── Basic checks ────────────────────────────────────────────────────────────

  isIos() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  isStandalone() {
    return ('standalone' in navigator && navigator.standalone) || window.matchMedia('(display-mode: standalone)').matches;
  }

  isSupported() {
    return 'Notification' in window;
  }

  getPermission() {
    if (!this.isSupported()) return 'unsupported';
    return Notification.permission;
  }

  // ── Permission + Web Push subscription ─────────────────────────────────────

  async requestPermission() {
    if (!this.isSupported()) {
      if (this.isIos() && !this.isStandalone()) {
        alert('📲 Para activar notificaciones en iPhone:\n\n1. Toca el botón Compartir (cuadrado con flecha ⬆️) en Safari.\n2. Toca "Agregar a pantalla de inicio".\n3. Abre Jarvis desde el icono en tu pantalla de inicio y vuelve a presionar "Activar alertas".');
      }
      return false;
    }
    try {
      const permission = await Notification.requestPermission();
      const granted = permission === 'granted';
      store.updateSettings({ notificationsEnabled: granted });
      if (granted) {
        // Subscribe to Web Push so background notifications work
        await this.subscribeToWebPush();
      }
      return granted;
    } catch (err) {
      console.error('Error solicitando permisos de notificación:', err);
      return false;
    }
  }

  /**
   * Subscribes this device to Web Push and registers the subscription with
   * the Jarvis backend so the server can send pushes when the app is closed.
   */
  async subscribeToWebPush({ forceNew = false } = {}) {
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        console.warn('Web Push no soportado en este navegador/dispositivo.');
        return null;
      }

      this.lastPushError = null;
      const reg = await navigator.serviceWorker.ready;
      const userId = getUserId();

      // Let the service worker know who we are, so it can re-subscribe on its
      // own if the browser rotates the subscription (pushsubscriptionchange).
      reg.active?.postMessage({ type: 'SET_PUSH_USER', userId, vapidKey: VAPID_PUBLIC_KEY });

      let sub = await reg.pushManager.getSubscription();

      // Discard subscriptions that are dead, expiring or tied to another VAPID key
      if (sub && (forceNew || this.isSubscriptionUnusable(sub))) {
        try { await sub.unsubscribe(); } catch { /* ignore */ }
        sub = null;
      }

      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
        });
      }

      this.pushSubscription = sub;

      const res = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, subscription: sub.toJSON() }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Servidor respondió ${res.status} ${json.error || ''}`.trim());

      // The server saw this endpoint rejected by the push service → make a new one
      if (json.stale && !forceNew) {
        console.warn('[Jarvis] Suscripción push caducada, creando una nueva...');
        return this.subscribeToWebPush({ forceNew: true });
      }

      console.log('[Jarvis] Web Push subscription registrada en el servidor ✅');
      this.syncToServer();
      return sub;
    } catch (err) {
      console.error('[Jarvis] Error suscribiendo a Web Push:', err);
      this.lastPushError = `${err?.name || 'Error'}: ${err?.message || err}`;
      return null;
    }
  }

  /**
   * Runs the full push chain step by step and returns human-readable lines,
   * so problems can be diagnosed on a phone without dev tools.
   */
  async runPushDiagnostics() {
    const lines = [];
    const ok = (m) => lines.push(`✅ ${m}`);
    const bad = (m) => lines.push(`❌ ${m}`);
    const info = (m) => lines.push(`ℹ️ ${m}`);
    const withTimeout = (p, ms, label) => Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}: sin respuesta en ${ms / 1000}s`)), ms)),
    ]);

    info(`Origen: ${location.origin}`);
    info(`Versión app: ${APP_BUILD} · ${this.isStandalone() ? 'instalada' : 'navegador'}`);
    info(`ID: ${getUserId()}`);

    if (!this.isSupported()) { bad('Este navegador no soporta notificaciones'); return lines; }
    const perm = Notification.permission;
    if (perm === 'granted') ok('Permiso de notificaciones concedido');
    else { bad(`Permiso de notificaciones: ${perm}. Actívalo en Ajustes del iPhone → Notificaciones → Jarvis`); return lines; }

    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      bad('Web Push no disponible (¿abriste Jarvis desde el icono de inicio?)');
      return lines;
    }

    let reg;
    try {
      reg = await withTimeout(navigator.serviceWorker.ready, 6000, 'Service worker');
      const swUrl = reg.active?.scriptURL || '(ninguno)';
      ok(`Service worker activo: ${swUrl.replace(location.origin, '')}`);
      try { await reg.update(); } catch { /* ignore */ }
    } catch (e) {
      bad(e.message);
      return lines;
    }

    try {
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        info(`Suscripción existente: ${new URL(existing.endpoint).host}${this.isSubscriptionUnusable(existing) ? ' (inválida, se renovará)' : ''}`);
      } else {
        info('No había suscripción, se creará una');
      }
    } catch (e) {
      bad(`Error leyendo suscripción: ${e.message}`);
    }

    // Force a fresh registration with the server
    const sub = await withTimeout(this.subscribeToWebPush(), 15000, 'Suscripción').catch(e => { bad(e.message); return null; });
    if (sub) ok('Suscripción registrada en el servidor');
    else { bad(`No se pudo suscribir: ${this.lastPushError || 'error desconocido'}`); return lines; }

    try {
      clearTimeout(this._syncTimer);
      const json = await this._doSync();
      if (json?.success) {
        ok(`Eventos sincronizados: ${json.events} eventos, ${json.recurring} programados`);
        if (json.cron?.ok) ok('Cron del servidor activo');
        else bad(`Cron del servidor: ${json.cron?.reason || 'desconocido'}`);
      } else {
        bad(`Sincronización falló: ${json?.error || 'sin respuesta'}`);
      }
    } catch (e) {
      bad(`Sincronización falló: ${e.message}`);
    }

    try {
      const res = await fetch('/api/push/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: getUserId() }),
      });
      const json = await res.json().catch(() => ({}));
      if (json.result === 'sent') ok('Push de prueba enviado desde el servidor: debería llegarte en unos segundos');
      else if (json.result === 'duplicate') info('Push de prueba ya enviado hace un momento, espera 20s');
      else bad(`Push de prueba: ${json.result || json.error || res.status}${json.statusCode ? ` (${json.statusCode})` : ''}${json.details ? ` ${json.details}` : ''}`);
    } catch (e) {
      bad(`Push de prueba falló: ${e.message}`);
    }

    // What the server will send next and what it already sent
    try {
      const res = await fetch('/api/push/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: getUserId() }),
      });
      const st = await res.json();
      const fmt = (ms) => new Date(ms).toLocaleString('es-MX', {
        weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      });
      info(`Zona horaria en servidor: ${st.timeZone || '?'} · aviso predeterminado: ${st.defaultReminderMinutes ?? '?'} min`);

      lines.push('', '📅 PRÓXIMOS AVISOS DEL SERVIDOR (48 h):');
      if (!st.upcoming?.length) lines.push('   (ninguno)');
      for (const u of st.upcoming || []) {
        lines.push(`• ${fmt(u.at)} — ${u.body}`);
      }

      lines.push('', '📨 ÚLTIMOS ENVÍOS:');
      if (!st.log?.length) lines.push('   (ninguno todavía)');
      for (const l of st.log || []) {
        const icon = l.result === 'sent' ? '✅' : '⚠️';
        lines.push(`${icon} ${fmt(l.t)} [${l.source}] ${l.result === 'sent' ? '' : l.result + ' · '}${l.body || l.key}`);
      }
    } catch (e) {
      bad(`No se pudo leer el estado del servidor: ${e.message}`);
    }

    return lines;
  }

  isSubscriptionUnusable(sub) {
    // Expires within the next day
    if (sub.expirationTime && sub.expirationTime < Date.now() + 24 * 60 * 60 * 1000) return true;
    // Created with a different VAPID key (e.g. keys were rotated)
    try {
      const key = sub.options?.applicationServerKey;
      if (key) {
        const current = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
        const existing = new Uint8Array(key);
        if (existing.length !== current.length || existing.some((b, i) => b !== current[i])) return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  /**
   * Uploads events, recurring events and reminder settings so the server cron
   * can send reminders while the app is closed. Debounced.
   */
  syncToServer() {
    clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(() => this._doSync().catch(() => {}), 1500);
  }

  /**
   * This month's spending (same rules as the Finanzas tab) for the daily
   * summary and the budget alerts the server sends.
   */
  _financeSnapshot() {
    const now = new Date();
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const spentByCat = {};
    let expense = 0;
    for (const t of store.getTransactions()) {
      const d = new Date(t.date);
      if (t.type === 'income' || d.getMonth() !== now.getMonth() || d.getFullYear() !== now.getFullYear()) continue;
      const amt = Number(t.amount) || 0;
      expense += amt;
      spentByCat[t.category] = (spentByCat[t.category] || 0) + amt;
    }
    const budgets = Object.entries(store.getBudgets())
      .filter(([, limit]) => Number(limit) > 0)
      .map(([category, limit]) => ({ category, limit: Number(limit), spent: spentByCat[category] || 0 }));
    return { month, expense, budgets };
  }

  async _doSync() {
    if (!this.isSupported() || Notification.permission !== 'granted') return;
    try {
      const settings = store.getSettings();
      const res = await fetch('/api/push/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: getUserId(),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          settings: {
            defaultReminderMinutes: settings.defaultReminderMinutes,
            notifyOnStart: settings.notifyOnStart,
            notificationsEnabled: settings.notificationsEnabled,
            dailySummaryEnabled: settings.dailySummaryEnabled,
            dailySummaryTime: settings.dailySummaryTime,
            budgetAlertsEnabled: settings.budgetAlertsEnabled,
            currency: settings.currency,
          },
          events: store.getEvents(),
          recurring: store.getRecurringEvents(),
          finance: this._financeSnapshot(),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (json.success) {
        console.log(`[Jarvis] Eventos sincronizados con el servidor (${json.events} eventos, ${json.recurring} programados) ✅`);
        if (json.cron && !json.cron.ok) console.warn('[Jarvis] Cron de recordatorios no configurado:', json.cron.reason);
      }
      return json;
    } catch (err) {
      console.warn('[Jarvis] Error sincronizando eventos con el servidor:', err);
      throw err;
    }
  }

  /**
   * Schedules precise server-side reminders for an event (advance reminder
   * and "starting now"). Even if this fails, the server cron sends them from
   * the synced events.
   */
  async scheduleServerReminder(event, reminderMinutes) {
    if (!this.isSupported() || Notification.permission !== 'granted') return;

    const settings = store.getSettings();
    const notifyOnStart = settings.notifyOnStart !== false;
    const leads = [];
    if (reminderMinutes > 0) leads.push(reminderMinutes);
    if ((notifyOnStart || reminderMinutes === 0) && reminderMinutes !== -1) leads.push(0);

    for (const lead of leads) {
      try {
        const res = await fetch('/api/push/schedule', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: getUserId(),
            event: {
              id: event.id,
              title: event.title,
              start: event.start_time,
              location: event.location || '',
            },
            reminderMinutes: lead,
          }),
        });

        const json = await res.json();
        if (json.success) {
          console.log(`[Jarvis] Recordatorio del servidor programado para ${json.scheduledFor} ✅`);
        } else if (json.skipped) {
          console.log(`[Jarvis] Recordatorio preciso omitido: ${json.reason}`);
        }
      } catch (err) {
        console.error('[Jarvis] Error programando recordatorio en servidor:', err);
      }
    }
  }

  async getExistingPushSubscription() {
    try {
      const reg = await navigator.serviceWorker.ready;
      this.pushSubscription = await reg.pushManager.getSubscription();
      return this.pushSubscription;
    } catch {
      return null;
    }
  }

  // ── Audio alert ─────────────────────────────────────────────────────────────

  playAlertSound() {
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      if (!this.audioCtx) {
        this.audioCtx = new AudioContext();
      }
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume();
      }

      const now = this.audioCtx.currentTime;
      const osc1 = this.audioCtx.createOscillator();
      const osc2 = this.audioCtx.createOscillator();
      const gainNode = this.audioCtx.createGain();

      osc1.type = 'sine';
      osc2.type = 'sine';

      osc1.frequency.setValueAtTime(1046.50, now);
      osc1.frequency.exponentialRampToValueAtTime(1318.51, now + 0.12);
      osc2.frequency.setValueAtTime(523.25, now);
      osc2.frequency.exponentialRampToValueAtTime(659.25, now + 0.12);

      gainNode.gain.setValueAtTime(0.2, now);
      gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.6);

      osc1.connect(gainNode);
      osc2.connect(gainNode);
      gainNode.connect(this.audioCtx.destination);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.6);
      osc2.stop(now + 0.6);
    } catch (e) {
      console.log('Audio chime info:', e);
    }
  }

  // ── In-app notification (when the app IS open) ───────────────────────────

  async sendNotification(title, options = {}) {
    this.playAlertSound();

    if ('vibrate' in navigator) {
      navigator.vibrate([150, 80, 150]);
    }

    if (!this.isSupported() || Notification.permission !== 'granted') {
      return false;
    }

    // Attempt via Service Worker first (required for iOS PWA)
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: 'SHOW_NOTIFICATION',
        title,
        options
      });
      return true;
    }

    // Fallback: standard web Notification
    try {
      new Notification(title, {
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        ...options
      });
      return true;
    } catch (e) {
      console.warn('Error en notificación directa:', e);
      return false;
    }
  }

  formatReminderText(minutes) {
    if (minutes >= 1440) {
      const days = Math.round(minutes / 1440);
      return days === 1 ? '1 día' : `${days} días`;
    }
    if (minutes >= 60) {
      const hours = Math.round(minutes / 60);
      return hours === 1 ? '1 hora' : `${hours} horas`;
    }
    return `${minutes} minutos`;
  }

  // ── In-app polling monitor (backup while app is open) ───────────────────────

  checkUpcomingEvents() {
    const events = store.getEvents();
    const settings = store.getSettings();
    const defaultRem = settings.defaultReminderMinutes !== undefined
      ? parseInt(settings.defaultReminderMinutes, 10)
      : 15;
    const notifyOnStart = settings.notifyOnStart !== false;
    const now = Date.now();

    events.forEach(evt => {
      const startTime = new Date(evt.start_time).getTime();
      const diffMinutes = Math.round((startTime - now) / 60000);

      const remMin = evt.reminder_minutes !== undefined && evt.reminder_minutes !== null
        ? parseInt(evt.reminder_minutes, 10)
        : defaultRem;

      // Condition 1: Advance reminder
      if (remMin > 0) {
        const keyAdvance = `${evt.id}_rem_${remMin}m`;
        if (diffMinutes <= remMin && diffMinutes >= Math.max(1, remMin - 3) && !this.notifiedEvents.has(keyAdvance)) {
          this.notifiedEvents.add(keyAdvance);
          this.saveNotifiedEvents();

          const label = this.formatReminderText(remMin);
          this.sendNotification(`⏰ Evento en ${label}: ${evt.title}`, {
            body: `Inicia a las ${new Date(evt.start_time).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}${evt.location ? ` en ${evt.location}` : ''}.`,
            tag: keyAdvance,
            requireInteraction: true
          });
        }
      }

      // Condition 2: Starting now
      if ((notifyOnStart || remMin === 0) && remMin !== -1) {
        const keyNow = `${evt.id}_now`;
        if (diffMinutes >= 0 && diffMinutes <= 4 && !this.notifiedEvents.has(keyNow)) {
          this.notifiedEvents.add(keyNow);
          this.saveNotifiedEvents();

          this.sendNotification(`🚨 ¡Comenzando ahora! ${evt.title}`, {
            body: `Tu evento "${evt.title}" está por comenzar.${evt.location ? ` Ubicación: ${evt.location}` : ''}`,
            tag: keyNow,
            requireInteraction: true
          });
        }
      }
    });

    // Monitoreo de eventos programados (mensuales y por días de la semana)
    try {
      const recurring = store.getRecurringEvents();
      const today = new Date();
      const currentDay = today.getDate();
      const currentDayOfWeek = today.getDay();
      const currentMonth = today.getMonth();
      const currentYear = today.getFullYear();
      const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();

      recurring.forEach(evt => {
        let isToday = false;
        if (evt.recurrence_type === 'weekly_days') {
          const days = Array.isArray(evt.days_of_week) ? evt.days_of_week : [];
          isToday = days.includes(currentDayOfWeek);
        } else {
          const effDay = Math.min(evt.day_of_month || 1, daysInMonth);
          isToday = (effDay === currentDay);
        }

        if (!isToday) return;

        const eventDate = new Date(currentYear, currentMonth, currentDay, evt.start_hour, evt.start_minute, 0);
        const startTime = eventDate.getTime();
        const diffMinutes = Math.round((startTime - now) / 60000);

        const remMin = evt.reminder_minutes !== undefined && evt.reminder_minutes !== null
          ? parseInt(evt.reminder_minutes, 10)
          : defaultRem;

        const todayKey = `${currentYear}-${currentMonth + 1}-${currentDay}`;

        if (remMin > 0) {
          const keyAdvance = `rec_${evt.id}_${todayKey}_rem_${remMin}m`;
          if (diffMinutes <= remMin && diffMinutes >= Math.max(1, remMin - 3) && !this.notifiedEvents.has(keyAdvance)) {
            this.notifiedEvents.add(keyAdvance);
            this.saveNotifiedEvents();

            const label = this.formatReminderText(remMin);
            this.sendNotification(`⏰ Evento programado en ${label}: ${evt.title}`, {
              body: `Inicia a las ${eventDate.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}${evt.location ? ` en ${evt.location}` : ''}.`,
              tag: keyAdvance,
              requireInteraction: true
            });
          }
        }

        if ((notifyOnStart || remMin === 0) && remMin !== -1) {
          const keyNow = `rec_${evt.id}_${todayKey}_now`;
          if (diffMinutes >= 0 && diffMinutes <= 4 && !this.notifiedEvents.has(keyNow)) {
            this.notifiedEvents.add(keyNow);
            this.saveNotifiedEvents();

            this.sendNotification(`🚨 ¡Comenzando ahora! ${evt.title}`, {
              body: `Tu evento programado "${evt.title}" está por comenzar.${evt.location ? ` Ubicación: ${evt.location}` : ''}`,
              tag: keyNow,
              requireInteraction: true
            });
          }
        }
      });
    } catch (e) {
      console.warn('Error monitoreando eventos recurrentes:', e);
    }
  }

  startMonitoring() {
    if (this.monitoringInterval) return;
    this.checkUpcomingEvents();
    this.monitoringInterval = setInterval(() => {
      this.checkUpcomingEvents();
    }, 30000);

    if (!this.isSupported()) return;

    // Ensure we have a working push subscription (this also syncs events)
    if (Notification.permission === 'granted') {
      this.subscribeToWebPush();
    }

    // Keep the server copy of events/settings up to date
    if (!this._storeUnsub) {
      this._storeUnsub = store.subscribe((topic) => {
        if (['calendar', 'recurring_events', 'settings', 'reset', 'finance', 'budgets'].includes(topic)) {
          this.syncToServer();
        }
      });
    }

    // Re-check the subscription when the app comes back to the foreground
    // (iOS PWAs are often resumed rather than relaunched).
    if (!this._visibilityBound) {
      this._visibilityBound = true;
      let lastCheck = Date.now();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (Notification.permission !== 'granted') return;
        if (Date.now() - lastCheck < 10 * 60 * 1000) return;
        lastCheck = Date.now();
        this.subscribeToWebPush();
      });
    }
  }

  stopMonitoring() {
    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
      this.monitoringInterval = null;
    }
  }

  // ── Test notification ────────────────────────────────────────────────────────

  async sendTestNotification() {
    const perm = this.getPermission();
    if (perm !== 'granted') {
      const granted = await this.requestPermission();
      if (!granted) {
        return { success: false, message: 'Permiso de notificaciones no concedido.' };
      }
    }

    const title = 'Jarvis: Alerta de Evento de Prueba ⏰';
    const body = 'Tu reunión "Revisión de Estrategia" comienza en 15 minutos en Google Meet.';
    await this.sendNotification(title, { body });

    return { success: true, message: 'Notificación de prueba enviada exitosamente.' };
  }
}

export const notificationManager = new NotificationManager();
export { getUserId };
