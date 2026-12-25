import nodemailer, { type Transporter } from 'nodemailer';
import { z } from 'zod/v3';
import type { CrowiPlugin, EmailMessage, MailSender, StateCell } from '@crowi/plugin-api';

const SmtpConfigSchema = z
  .object({
    /** SMTP server hostname. Empty disables the sender (send() throws). */
    host: z.string().trim().default(''),
    /** SMTP server port. 465 implies an implicit TLS connection. */
    port: z.coerce.number().int().min(1).max(65535).default(587),
    /** SMTP auth username. Leave empty for unauthenticated relays. */
    user: z.string().trim().default(''),
    /** SMTP auth password. */
    password: z.string().describe('@sensitive SMTP password').default(''),
    /**
     * Use an implicit TLS connection from the start. Leave false for
     * STARTTLS on 587 / 25; the runtime also forces this on for port
     * 465 regardless of this flag.
     */
    secure: z.boolean().default(false),
    /** Send even when the server's certificate cannot be verified. Off keeps Node's own checks, except on the same machine. */
    allowInvalidCertificate: z.boolean().default(false),
  })
  .strict();

type SmtpConfig = z.infer<typeof SmtpConfigSchema>;

export interface SmtpDriverState {
  transport: Transporter | null;
}

const plugin: CrowiPlugin = {
  name: '@crowi/plugin-mail-smtp',
  version: '0.1.0-dev',
  configSchema: SmtpConfigSchema,
  adminPlacement: {
    label: 'SMTP',
    icon: 'mail',
    // section omitted: derived from registerMailSender → 'mail'
  },
  configI18n: {
    en: {
      allowInvalidCertificate: {
        label: 'Skip certificate verification',
        description:
          'Turn on only for a server with a self-signed certificate on a network you trust. While it is on, someone between Crowi and the server can impersonate it and read the mail, including password reset links, and the SMTP password.',
      },
    },
    ja: {
      allowInvalidCertificate: {
        label: '証明書を確認しない',
        description:
          '信頼できるネットワークにある、自己署名の証明書を使うサーバーのときだけオンにしてください。オンの間は、途中の経路にいる人がサーバーになりすまして、パスワード再設定のリンクを含むメールや SMTP のパスワードを読める可能性があります。',
      },
    },
  },
  // `host` defaults to '' (a valid Zod value) but `send()` throws until
  // it's set — see feature-core-config-readiness-and-mail. `user` /
  // `password` are intentionally NOT declared here: an unauthenticated
  // relay (no auth) is a legitimate configuration. `port` / `secure` both
  // have working defaults.
  readiness: {
    registry: 'mail',
    driver: 'smtp',
    requiredConfigFields: ['host'],
  },

  registerMailSender: (registry, ctx) => {
    const config = ctx.config<SmtpConfig>();
    const cell = ctx.state<SmtpDriverState>({ transport: buildTransport(config) });
    registry.register('smtp', createSmtpSender(cell));
    ctx.log.debug('registered smtp mail sender (host=%s)', config.host || '<unset>');
  },

  reconfigure: (ctx) => {
    const config = ctx.config<SmtpConfig>();
    const next: SmtpDriverState = { transport: buildTransport(config) };
    const cell = ctx.state<SmtpDriverState>(next);
    cell.set(next, { dispose: (prev) => prev.transport?.close() });
    ctx.log.debug('reconfigured smtp mail sender (host=%s)', config.host || '<unset>');
  },
};

export default plugin;

const LOOPBACK_ADDRESSES: readonly string[] = ['127.0.0.1', '::1'];

/**
 * Build a nodemailer transport from config, or `null` when no host is
 * configured (so the sender reports a clear "not configured" error
 * rather than failing deep inside nodemailer).
 */
export function buildTransport(config: SmtpConfig): Transporter | null {
  if (!config.host) {
    return null;
  }
  const secure = config.secure || config.port === 465;
  // nodemailer asks the DNS server for `localhost` too, and a forged answer would take an unverified connection off this
  // machine. The address leaves nothing to ask; the name still goes to the server in the TLS handshake.
  const isLocalhost = config.host.toLowerCase() === 'localhost';
  const host = isLocalhost ? '127.0.0.1' : config.host;
  // Nobody can sit between Crowi and a server on the same machine, and a mail server's own certificate rarely names it.
  const skipVerification = config.allowInvalidCertificate || LOOPBACK_ADDRESSES.includes(host);
  return nodemailer.createTransport({
    host,
    port: config.port,
    secure,
    auth:
      config.user && config.password
        ? {
            user: config.user,
            pass: config.password,
          }
        : undefined,
    // The library waits minutes for a connection by default, and an administrator's test mail waits with it. The last
    // limit also covers a server that scans the message before it accepts it.
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    socketTimeout: 120_000,
    ...(skipVerification ? { tls: { rejectUnauthorized: false, ...(isLocalhost ? { servername: 'localhost' } : {}) } } : {}),
  });
}

const CERTIFICATE_ERROR_CODES: readonly string[] = [
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_REVOKED',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
];

/** nodemailer puts its own code in `code` and keeps Node's in `originalCode`. */
function certificateErrorCode(err: unknown): string | undefined {
  const { code, originalCode } = (err ?? {}) as { code?: unknown; originalCode?: unknown };
  return CERTIFICATE_ERROR_CODES.find((known) => known === originalCode || known === code);
}

/**
 * Build the mail sender around a hot-reload {@link StateCell}. `send`
 * reads the cell through `withValue()`, which snapshots the transport
 * for the duration of the call so a concurrent `reconfigure` cannot
 * swap it out mid-send; the `EmailMessage` is a subset of nodemailer's
 * `Mail.Options`, so it is passed through verbatim.
 */
export function createSmtpSender(cell: StateCell<SmtpDriverState>): MailSender {
  return {
    async send(message: EmailMessage) {
      return cell.withValue(async ({ transport }) => {
        if (!transport) {
          throw new Error('@crowi/plugin-mail-smtp: SMTP host is not configured.');
        }
        const sent = transport.sendMail({
          to: message.to,
          from: message.from,
          subject: message.subject,
          text: message.text,
          html: message.html,
          replyTo: message.replyTo,
          cc: message.cc,
          bcc: message.bcc,
        });
        await sent.catch((err: unknown) => {
          const code = certificateErrorCode(err);
          if (!code) throw err;
          const refused = new Error(
            `The SMTP server's certificate could not be verified (${code}). Install a valid certificate on the server, give Crowi the CA with NODE_EXTRA_CA_CERTS, or turn on "Skip certificate verification" in the SMTP settings.`,
          );
          throw Object.assign(refused, { cause: err });
        });
      });
    },
  };
}
