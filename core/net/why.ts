/**
 * Why a packet could not be sent, in words a person can act on.
 *
 * "No route to host" on a Mac is very often not the network at all: since macOS 15 an app that has not been allowed
 * onto the local network (the prompt was answered Don't Allow, or never seen) is told exactly that for every
 * address on it. So the sentence says where to look.
 */
import { t } from '../i18n/i18n';

export function sendWhy(err: { code?: string; message?: string } | null | undefined, address: string, platform: string = process.platform): string {
  const code = err && err.code;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return platform === 'darwin' ? t('{address} cannot be reached from this computer (if it is on this network, allow Endless Cues in System Settings ▸ Privacy & Security ▸ Local Network)', { address }) : t('{address} cannot be reached from this computer', { address });
  }
  return (err && err.message) || t('could not be sent');

}
