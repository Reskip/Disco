import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import type { HomeWidgetPlan } from '@disco/core/types';
import { apiUrl, WidgetError } from './schema.js';

const blocked = new BlockList();
for (const [base, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
  ['168.63.129.16', 32],
] as const)
  blocked.addSubnet(base, bits);
export const publicAddress = (address: string) => isIPv4(address) && !blocked.check(address);
export async function callApi(plan: NonNullable<HomeWidgetPlan['request']>, token?: string) {
  const url = apiUrl(plan.url);
  const addresses = await lookup(url.hostname, { family: 4, all: true }).catch(() => []);
  if (!addresses.length || !addresses.every((a) => publicAddress(a.address)))
    throw new WidgetError('外部 API 地址不可用');
  // Connect directly to the checked IP. Keep the original Host and TLS servername.
  // No redirects, proxy, shared cookie jar or user-controlled headers.
  return new Promise<unknown>((resolve, reject) => {
    const req = request(
      {
        hostname: addresses[0].address,
        servername: url.hostname,
        agent: false,
        method: plan.method,
        path: url.pathname + url.search,
        signal: AbortSignal.timeout(15000),
        headers: {
          Host: url.hostname,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 256 * 1024) {
            req.destroy();
            reject(new WidgetError('API 返回数据过大'));
          } else chunks.push(chunk);
        });
        res.once('error', () => reject(new WidgetError('API 读取失败')));
        res.once('end', () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode > 299)
            return reject(new WidgetError('API 请求失败 · ' + res.statusCode));
          try {
            resolve(bytes ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null);
          } catch {
            reject(new WidgetError('API 应返回 JSON'));
          }
        });
      }
    );
    req.once('error', () => reject(new WidgetError('无法连接外部 API')));
    req.end(plan.method === 'POST' ? plan.body : undefined);
  });
}
