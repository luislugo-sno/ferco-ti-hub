import { formatCodigoTicket, getPrioridadMeta, TicketTI } from '../types/tickets';
import {
  DEFAULT_NOTIFICATION_EMAILS,
  fetchNotificationEmailsFromSupabase,
} from './supabase';

const EMAILJS_ENDPOINT = 'https://api.emailjs.com/api/v1.0/email/send';

export interface EmailDispatchSummary {
  ok: boolean;
  partial: boolean;
  sentCount: number;
  totalCount: number;
  sentEmails: string[];
  failedEmails: string[];
  error?: string;
}

interface EmailJsCredentials {
  serviceId: string;
  templateId: string;
  publicKey: string;
}

function getEmailJsCredentials(): EmailJsCredentials {
  const rawService = import.meta.env.VITE_EMAILJS_SERVICE_ID as string | undefined;
  const rawTemplate = import.meta.env.VITE_EMAILJS_TEMPLATE_ID as string | undefined;
  const rawPublicKey = import.meta.env.VITE_EMAILJS_PUBLIC_KEY as string | undefined;

  const clean = (val: string | undefined, placeholder: string): string => {
    if (!val) return '';
    const trimmed = val.trim();
    if (!trimmed || trimmed === placeholder) return '';
    return trimmed;
  };

  return {
    serviceId: clean(rawService, 'tu_service_id_emailjs'),
    templateId: clean(rawTemplate, 'tu_template_id_emailjs'),
    publicKey: clean(rawPublicKey, 'tu_public_key_emailjs'),
  };
}

export function isEmailJsConfigured(): boolean {
  const { serviceId, templateId, publicKey } = getEmailJsCredentials();
  return Boolean(serviceId && templateId && publicKey);
}

function buildEmailTemplateParams(ticket: TicketTI, toEmail: string) {
  const score = Number(ticket?.score_prioridad) || 1;
  const prioridadMeta = getPrioridadMeta(score);
  const tipoSolicitud =
    ticket?.tipo_solicitud ||
    (String(ticket?.categoria || '')
      .toLowerCase()
      .startsWith('odoo -')
      ? 'Consultas sobre Odoo'
      : 'Soporte Técnico / TI');

  const cantidadImagenes = Array.isArray(ticket?.imagenes_urls)
    ? ticket.imagenes_urls.length
    : 0;

  return {
    to_email: toEmail,
    codigo_ticket: formatCodigoTicket(ticket?.codigo_ticket),
    tipo_solicitud: tipoSolicitud,
    prioridad: `Score ${score} (${prioridadMeta.codigoSLA})`,
    solicitante: ticket?.solicitante_nombre || 'Solicitante',
    ubicacion: ticket?.departamento_tienda || 'ADMINISTRACIÓN',
    categoria: ticket?.categoria || 'General',
    titulo: ticket?.titulo || 'Sin asunto',
    descripcion: ticket?.descripcion || 'Sin descripción adicional.',
    cantidad_imagenes: cantidadImagenes,
  };
}

async function postSingleEmailJs(
  credentials: EmailJsCredentials,
  ticket: TicketTI,
  recipientEmail: string
): Promise<string> {
  const response = await fetch(EMAILJS_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      service_id: credentials.serviceId,
      template_id: credentials.templateId,
      user_id: credentials.publicKey,
      template_params: buildEmailTemplateParams(ticket, recipientEmail),
    }),
  });

  const responseText = await response.text();
  if (!response.ok) {
    throw new Error(
      responseText?.trim() || `Error HTTP ${response.status} desde EmailJS`
    );
  }
  return recipientEmail;
}

async function resolveActiveRecipients(overrideEmails?: string[]): Promise<string[]> {
  if (Array.isArray(overrideEmails) && overrideEmails.length > 0) {
    const cleaned = Array.from(
      new Set(
        overrideEmails
          .map((e) => String(e || '').trim().toLowerCase())
          .filter((e) => e.includes('@'))
      )
    );
    if (cleaned.length > 0) return cleaned;
  }

  try {
    const res = await fetchNotificationEmailsFromSupabase();
    if (Array.isArray(res.emails) && res.emails.length > 0) {
      return res.emails;
    }
  } catch (err) {
    console.warn(
      '[Notificaciones Correo]: Falló lectura de notification_emails en Supabase, usando lista por defecto:',
      err
    );
  }

  return [...DEFAULT_NOTIFICATION_EMAILS];
}

/**
 * Envía notificaciones automáticas por Correo Electrónico vía EmailJS a todos los
 * destinatarios configurados en app_config ('notification_emails') usando Promise.allSettled.
 */
export async function sendEmailTicketNotification(
  ticket: TicketTI,
  overrideEmails?: string[]
): Promise<EmailDispatchSummary> {
  const recipients = await resolveActiveRecipients(overrideEmails);
  const credentials = getEmailJsCredentials();

  if (!credentials.serviceId || !credentials.templateId || !credentials.publicKey) {
    const missingMsg =
      'Falta configurar VITE_EMAILJS_SERVICE_ID, VITE_EMAILJS_TEMPLATE_ID o VITE_EMAILJS_PUBLIC_KEY en las variables de entorno.';
    console.warn(`[EmailJS Omitido]: ${missingMsg}`);
    return {
      ok: false,
      partial: false,
      sentCount: 0,
      totalCount: recipients.length,
      sentEmails: [],
      failedEmails: recipients,
      error: missingMsg,
    };
  }

  const results = await Promise.allSettled(
    recipients.map((email) => postSingleEmailJs(credentials, ticket, email))
  );

  const sentEmails: string[] = [];
  const failedEmails: string[] = [];
  let firstErrorMessage: string | undefined;

  results.forEach((res, idx) => {
    const targetEmail = recipients[idx];
    if (res.status === 'fulfilled') {
      sentEmails.push(targetEmail);
    } else {
      failedEmails.push(targetEmail);
      const reasonMsg =
        res.reason instanceof Error
          ? res.reason.message
          : String(res.reason || 'Error desconocido al enviar correo');
      if (!firstErrorMessage) {
        firstErrorMessage = reasonMsg;
      }
      console.error(`[EmailJS Error -> ${targetEmail}]:`, reasonMsg);
    }
  });

  const allSucceeded = sentEmails.length === recipients.length && recipients.length > 0;
  const partial = sentEmails.length > 0 && failedEmails.length > 0;

  return {
    ok: allSucceeded,
    partial,
    sentCount: sentEmails.length,
    totalCount: recipients.length,
    sentEmails,
    failedEmails,
    error: firstErrorMessage,
  };
}

/**
 * Dispara un correo electrónico de prueba real mediante EmailJS a los destinatarios activos
 */
export async function sendEmailTestNotification(
  overrideEmails?: string[]
): Promise<EmailDispatchSummary> {
  const dummyTicket: TicketTI = {
    id: 'test-emailjs-notification',
    codigo_ticket: 999,
    created_at: new Date().toISOString(),
    tipo_solicitud: 'Consultas sobre Odoo',
    solicitante_nombre: 'Prueba de Sistema BI/TI',
    departamento_tienda: 'BI/TI | CDP1',
    categoria: 'Odoo - Punto de Venta / TPV',
    titulo: `Verificación de Notificación por Correo (${formatCodigoTicket(999)})`,
    descripcion:
      'Este es un correo de prueba disparado desde Configurar Formulario en el Hub Operativo TI/BI de Grupo Comercializadora Ferco.',
    impacto: 3,
    urgencia: 3,
    score_prioridad: 9,
    estado: 'Bandeja de Entrada',
    asignado_a: 'Luis Lugo - Analista BI/TI',
    nota_publica: '',
    notas_tecnicas: '',
    fecha_resolucion: null,
    imagenes_urls: ['https://ferco-ti-hub.netlify.app/gcf_logo.png'],
    respuestas_extra: {},
  };

  return sendEmailTicketNotification(dummyTicket, overrideEmails);
}

/**
 * Reproduce un beep técnico corto y sutil usando Web Audio API (sin archivos MP3 externos)
 */
export function playAlertBeep(isCritical = false): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const playTone = (freq: number, startOffset: number, duration: number, gainVal: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + startOffset);

      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + startOffset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration + 0.01);
    };

    if (isCritical) {
      playTone(880, 0, 0.11, 0.16);
      playTone(1174.66, 0.14, 0.16, 0.18);
    } else {
      playTone(740, 0, 0.09, 0.12);
      playTone(987.77, 0.11, 0.12, 0.14);
    }

    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 600);
  } catch {
    // El navegador puede bloquear Web Audio si aún no hubo interacción previa
  }
}

/**
 * Solicita permiso para la Web Notification API del navegador
 */
export async function requestBrowserNotificationPermission(): Promise<NotificationPermission> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'denied';
  }
  if (Notification.permission === 'granted') {
    return 'granted';
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/**
 * Lanza una notificación nativa del navegador + beep Web Audio cuando entra un ticket nuevo en tiempo real
 */
export function triggerBrowserTicketNotification(ticket: TicketTI): void {
  const isCritical = (Number(ticket?.score_prioridad) || 1) >= 6;
  playAlertBeep(isCritical);

  if (typeof window === 'undefined' || !('Notification' in window)) {
    return;
  }

  if (Notification.permission === 'granted') {
    try {
      const code = formatCodigoTicket(ticket.codigo_ticket);
      const n = new Notification(
        `[FER-TI] ${code} (${ticket.categoria}) - Prioridad ${ticket.score_prioridad}`,
        {
          body: `Solicitante: ${ticket.solicitante_nombre} (${ticket.departamento_tienda})\nAsunto: ${ticket.titulo}\nAsignado a: ${ticket.asignado_a}`,
          icon: '/gcf_icon.svg',
          tag: `ferco-ticket-${ticket.id}`,
        }
      );
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch (err) {
      console.warn('No se pudo mostrar notificación nativa:', err);
    }
  }
}
