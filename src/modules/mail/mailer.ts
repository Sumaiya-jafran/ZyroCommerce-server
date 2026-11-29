import nodemailer, { type Transporter } from 'nodemailer';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Transactional email behind one interface: Resend in production, Mailpit (SMTP) locally. */
export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

/** Keeps messages in memory. Tests only; env validation refuses it in production. */
export class MemoryMailer implements Mailer {
  readonly sent: MailMessage[] = [];

  send(message: MailMessage): Promise<void> {
    this.sent.push(message);
    return Promise.resolve();
  }

  last(): MailMessage | undefined {
    return this.sent.at(-1);
  }
}

export class SmtpMailer implements Mailer {
  readonly #transport: Transporter;
  readonly #from: string;

  constructor(url: string, from: string) {
    this.#transport = nodemailer.createTransport(url);
    this.#from = from;
  }

  async send(message: MailMessage): Promise<void> {
    await this.#transport.sendMail({ from: this.#from, ...message });
  }
}

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

/** Resend HTTP API (POST /emails). Free plan limits are in docs/decisions.md. */
export class ResendMailer implements Mailer {
  readonly #apiKey: string;
  readonly #from: string;
  readonly #fetch: typeof fetch;

  constructor(apiKey: string, from: string, fetchImpl: typeof fetch = fetch) {
    this.#apiKey = apiKey;
    this.#from = from;
    this.#fetch = fetchImpl;
  }

  async send(message: MailMessage): Promise<void> {
    const response = await this.#fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.#apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: this.#from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        html: message.html,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    // Status only: the response body can echo the recipient address.
    if (!response.ok)
      throw new Error(`Resend rejected the email with status ${String(response.status)}`);
  }
}
