/**
 * Why a packet could not be sent, in words a person can act on.
 *
 * "No route to host" on a Mac is very often not the network at all: since macOS 15 an app that has not been allowed
 * onto the local network (the prompt was answered Don't Allow, or never seen) is told exactly that for every
 * address on it. So the sentence says where to look.
 */
export function sendWhy(err: { code?: string; message?: string } | null | undefined, address: string, platform: string = process.platform): string {
  const code = err && err.code;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return `${address} cannot be reached from this computer${platform === 'darwin' ? ' (if it is on this network, allow Endless Cues in System Settings ▸ Privacy & Security ▸ Local Network)' : ''}`;
  }
  return (err && err.message) || 'could not be sent';
}
