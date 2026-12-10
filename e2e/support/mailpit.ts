import { setTimeout as sleep } from 'node:timers/promises';
import { localRuntime } from './runtime';

export interface MailpitAddress {
  Name?: string;
  Address: string;
}

export interface MailpitMessage {
  ID: string;
  From: MailpitAddress;
  To: MailpitAddress[];
  Subject: string;
  Created: string;
  Size?: number;
  [key: string]: unknown;
}

export interface WaitForMailpitOptions {
  timeout?: number;
  interval?: number;
}

function mailpitBase(): string {
  return localRuntime().mailpitUrl;
}

/** All messages currently in Mailpit (the local Supabase auth mailbox). */
export async function mailpitMessages(): Promise<MailpitMessage[]> {
  const response = await fetch(`${mailpitBase()}/api/v1/messages`);
  if (!response.ok) {
    throw new Error(`Mailpit messages request failed (${response.status}): ${await response.text()}`);
  }
  const body = (await response.json()) as { messages?: MailpitMessage[] };
  return body.messages ?? [];
}

/** Full message detail, including HTML/Text bodies. */
export async function mailpitMessage(id: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${mailpitBase()}/api/v1/message/${encodeURIComponent(id)}`);
  if (!response.ok) {
    throw new Error(`Mailpit message request failed (${response.status}): ${await response.text()}`);
  }
  return (await response.json()) as Record<string, unknown>;
}

/** Delete every message so a test can wait for the next one deterministically. */
export async function clearMailpit(): Promise<void> {
  const response = await fetch(`${mailpitBase()}/api/v1/messages`, { method: 'DELETE' });
  if (!response.ok) {
    throw new Error(`Mailpit clear request failed (${response.status}): ${await response.text()}`);
  }
}

/**
 * Poll Mailpit until a message matches. Useful for auth flows that send mail.
 *
 *   await clearMailpit();
 *   // trigger the email...
 *   const message = await waitForMailpitMessage((m) => m.To.some((t) => t.Address === email));
 */
export async function waitForMailpitMessage(
  predicate: (message: MailpitMessage) => boolean,
  options: WaitForMailpitOptions = {},
): Promise<MailpitMessage> {
  const timeout = options.timeout ?? 10_000;
  const interval = options.interval ?? 250;
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    const messages = await mailpitMessages();
    const match = messages.find(predicate);
    if (match) return match;
    await sleep(interval);
  }
  throw new Error(`No Mailpit message matched within ${timeout}ms.`);
}
