import { isIP } from 'node:net';

export function parsePublicOrigin(value?: string) {
  if (!value) return;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(value) || url.username || url.password)
    throw Error('PUBLIC_ORIGIN must be an HTTP(S) origin without credentials, path, query or fragment');
  return url;
}

function loopback(address: string) {
  return address === 'localhost' || address === '::1' || address === '[::1]' ||
    (isIP(address) === 4 && address.startsWith('127.'));
}

export function accessConfig(env: NodeJS.ProcessEnv) {
  const mode = env.ACCESS_MODE ?? 'local';
  if (mode !== 'local' && mode !== 'server')
    throw Error('ACCESS_MODE must be local or server');

  const password = env.APP_PASSWORD;
  if ((mode === 'server' || password) && !password?.trim())
    throw Error('Set a non-blank APP_PASSWORD for server mode or clear it for local mode');

  const host = env.HOST || '127.0.0.1';
  // Compose passes the host-side IP separately from the container listener.
  const published = env.BIND_ADDRESS;
  const bracketedIPv6 = published?.startsWith('[') && published.endsWith(']') && isIP(published.slice(1, -1)) === 6;
  if (published !== undefined && !isIP(published) && !bracketedIPv6)
    throw Error('BIND_ADDRESS must be an IP address');
  const publicOrigin = parsePublicOrigin(env.PUBLIC_ORIGIN);
  if (mode === 'local') {
    if (!loopback(published ?? host))
      throw Error('Local mode requires a loopback BIND_ADDRESS (HOST outside Compose). Use ACCESS_MODE=server and APP_PASSWORD for network access.');
    if (publicOrigin && !loopback(publicOrigin.hostname))
      throw Error('Remote PUBLIC_ORIGIN requires ACCESS_MODE=server and APP_PASSWORD');
  }
  return { host, password, publicOrigin: publicOrigin?.origin };
}
